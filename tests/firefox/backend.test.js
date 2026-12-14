import { test, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FirefoxBackend, createFirefoxHost, firefoxConfigPath, firefoxEngineVersion, remoteValue, validateEndpoint } from "../../native-host/src/firefox/backend.ts";

test("concurrent first host requests share one Firefox BiDi session", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "firefox-host-"));
  const previousRuntime = process.env.OPENCODE_BROWSER_RUNTIME_DIR;
  process.env.OPENCODE_BROWSER_RUNTIME_DIR = root;
  let sessions = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request, server) { if (!server.upgrade(request)) return new Response("Expected WebSocket", { status: 400 }); },
    websocket: { message(socket, text) {
      const { id, method } = JSON.parse(text);
      if (method === "session.new" && ++sessions > 1) {
        socket.send(JSON.stringify({ id, type: "error", error: "session not created", message: "Already connected" }));
      } else {
        const result = method === "session.new" ? { sessionId: "fixture", capabilities: { browserName: "firefox", browserVersion: "144.0" } } : {};
        socket.send(JSON.stringify({ id, type: "success", result }));
      }
    } },
  });
  const host = createFirefoxHost({ getProfile: () => ({ profileId: "fixture", browserName: "Firefox" }), onEvent() {} });
  try {
    const config = firefoxConfigPath("fixture");
    fs.mkdirSync(path.dirname(config));
    fs.writeFileSync(config, JSON.stringify({ endpoint: `ws://127.0.0.1:${server.port}/session` }));
    const calls = await Promise.allSettled([
      host("firefox.downloadCapabilities", {}),
      host("firefox.downloadCapabilities", {}),
    ]);
    expect(sessions).toBe(1);
    expect(calls).toEqual(Array(2).fill({ status: "fulfilled", value: { started: true, completed: true } }));
  } finally {
    try { await host.close(); } finally {
      await server.stop(true);
      if (previousRuntime === undefined) delete process.env.OPENCODE_BROWSER_RUNTIME_DIR;
      else process.env.OPENCODE_BROWSER_RUNTIME_DIR = previousRuntime;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("BiDi accepts supported Gecko engines independently of fork product versions", () => {
  const userAgent = "Mozilla/5.0 (X11; Linux x86_64; rv:160.0) Gecko/20100101 Firefox/160.0";
  expect(firefoxEngineVersion({ browserName: "zen", browserVersion: "1.24.2b", userAgent })).toBe("160.0");
  expect(firefoxEngineVersion({ browserName: "Waterfox", browserVersion: "6.6.17", userAgent })).toBe("160.0");
  expect(firefoxEngineVersion({ browserName: "firefox", browserVersion: "140.9.0esr" })).toBe("140.9.0");
  expect(firefoxEngineVersion({ browserName: "firefox", browserVersion: "157.0.1", userAgent: userAgent.replace("rv:160.0", "rv:128.0") })).toBe("157.0.1");
  expect(firefoxEngineVersion({ browserName: "firefox", browserVersion: "1.24.2b", userAgent })).toBe("160.0");
  for (const capabilities of [
    { browserName: "Waterfox", browserVersion: "200", userAgent: userAgent.replace("rv:160.0", "rv:128.0") },
    { browserName: "Firefox", browserVersion: "139.0", userAgent }, { browserName: "unknown", browserVersion: "999" },
    { browserVersion: "unknown", userAgent: "Mozilla/5.0 (KHTML, like Gecko) Chrome/160.0" },
  ]) expect(() => firefoxEngineVersion(capabilities)).toThrow("Firefox 140 or later");
});

test("remote transport rejects non-loopback, authenticated, or ambiguous endpoints", () => {
  expect(validateEndpoint("ws://127.0.0.1:9223/session")).toBe("ws://127.0.0.1:9223/session");
  for (const endpoint of ["ws://localhost:9223/session", "ws://0.0.0.0:9223/session", "ws://127.0.0.1:9223/session?token=secret", "wss://127.0.0.1:9223/session", "ws://name:secret@127.0.0.1:9223/session"]) expect(() => validateEndpoint(endpoint)).toThrow();
});
test("duplicate URLs cannot substitute for a verified extension nonce", async () => {
  const backend = new FirefoxBackend(); backend.connect = async () => {};
  let markers = { first: "a".repeat(32), second: "b".repeat(32) };
  backend.send = async (method, p) => method === "browsingContext.getTree" ? { contexts: [{ context: "first", url: "https://same.test/" }, { context: "second", url: "https://same.test/" }] } : { type: "success", result: { type: "string", value: markers[p.target?.context] } };
  await backend.attach(7, "b".repeat(32)); expect(backend.contexts.get(7)).toBe("second");
  await expect(backend.attach(8, "c".repeat(32))).rejects.toThrow("could not be verified");
  markers.first = markers.second;
  await expect(backend.attach(9, "b".repeat(32))).rejects.toThrow("could not be verified");
  expect([...backend.contexts.keys()]).toEqual([7]);
});
test("commands cannot use unclaimed tabs or objects from another tab", async () => {
  const backend = new FirefoxBackend(); backend.contexts.set(1, "owned"); backend.objects.set("node", { context: "other", sharedId: "node" });
  await expect(backend.command(2, "Runtime.evaluate", { expression: "1" })).rejects.toThrow("bridge required");
  await expect(backend.command(1, "DOM.setFileInputFiles", { objectId: "node", files: [] })).rejects.toThrow("Stale");
  await expect(backend.command(1, "Tracing.start")).rejects.toThrow("unsupported_capability");
});
test("trusted input uses BiDi actions and preserves pointer identity for dragging", async () => {
  const backend = new FirefoxBackend(); backend.contexts.set(3, "owned"); const calls = [];
  backend.send = async (method, p) => { calls.push({ method, p }); return {}; };
  await backend.command(3, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 20 });
  await backend.command(3, "Input.dispatchMouseEvent", { type: "mousePressed", button: "left" });
  await backend.command(3, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 80, y: 90 });
  await backend.command(3, "Input.dispatchMouseEvent", { type: "mouseReleased", button: "left" });
  expect(calls.every(c => c.method === "input.performActions" && c.p.context === "owned" && c.p.actions[0].id === "opencode-pointer")).toBe(true);
  expect(calls.map(c => c.p.actions[0].actions[0].type)).toEqual(["pointerMove", "pointerDown", "pointerMove", "pointerUp"]);
});
test("remote values deserialize nested arrays and records", () => {
  expect(remoteValue({ type: "object", value: [["items", { type: "array", value: [{ type: "number", value: 2 }, { type: "null" }] }]] })).toEqual({ items: [2, null] });
});

test("finalizing one tab preserves another session and releases the last BiDi session", async () => {
  const backend = new FirefoxBackend(); const calls = [];
  backend.contexts.set(1, "first"); backend.contexts.set(2, "second");
  backend.sessionId = "owned-session"; backend.socket = { readyState: 1, close() { calls.push("socket.close"); } };
  backend.send = async method => { calls.push(method); return {}; };
  await backend.detach(1);
  expect(backend.contexts.get(2)).toBe("second");
  expect(calls.includes("session.end")).toBe(false);
  await backend.detach(2);
  expect(calls.filter(method => method === "session.end").length).toBe(1);
  expect(backend.sessionId).toBe(null);
});

test("reset removes only this tab's environment preloads", async () => {
  const backend = new FirefoxBackend(); const calls = [];
  backend.contexts.set(1, "first"); backend.contexts.set(2, "second");
  backend.environmentPreloads.set(1, ["one"]); backend.environmentPreloads.set(2, ["two"]);
  backend.send = async (method, params) => { calls.push({ method, params }); return {}; };
  await backend.command(1, "Emulation.clearDeviceMetricsOverride");
  expect(calls[0]).toEqual({ method: "script.removePreloadScript", params: { script: "one" } });
  expect(backend.environmentPreloads.get(2)).toEqual(["two"]);
  expect(calls.at(-1).params.context).toBe("first");
});

test("native prompt recovery uses its owned child context without querying the blocked page", async () => {
  const backend = new FirefoxBackend(), calls = [];
  backend.contexts.set(1, "owned-root"); backend.frameTabs.set("owned-child", 1);
  backend.event({ method: "browsingContext.userPromptOpened", params: { context: "owned-child", type: "prompt", message: "Fixture" } });
  backend.send = async (method, params) => { calls.push({ method, params }); return {}; };
  await backend.command(1, "Page.handleJavaScriptDialog", { agentFrameId: "old-frame", accept: false });
  expect(calls).toEqual([{ method: "browsingContext.handleUserPrompt", params: { context: "owned-child", accept: false } }]);
});

test("failed attachment removes its own preload without affecting another tab", async () => {
  const backend = new FirefoxBackend(), removed = [];
  backend.connect = async () => {};
  backend.contexts.set(2, "another-tab"); backend.preloads.set(2, "another-preload");
  backend.send = async (method, params) => {
    if (method === "browsingContext.getTree") return { contexts: [{ context: "fixture" }] };
    if (method === "script.evaluate") return { type: "success", result: { type: "string", value: "a".repeat(32) } };
    if (method === "script.addPreloadScript") return { script: "failed-preload" };
    if (method === "script.callFunction") throw Error("Attachment interrupted");
    if (method === "script.removePreloadScript") removed.push(params.script);
    return {};
  };
  await expect(backend.attach(1, "a".repeat(32))).rejects.toThrow("Attachment interrupted");
  expect(backend.contexts.has(1)).toBe(false); expect(backend.preloads.has(1)).toBe(false);
  expect(removed).toEqual(["failed-preload"]);
  expect(backend.contexts.get(2)).toBe("another-tab"); expect(backend.preloads.get(2)).toBe("another-preload");
});

test("read-view commands run in an isolated BiDi sandbox, never in the page realm", async () => {
  const backend = new FirefoxBackend(); backend.contexts.set(4, "owned"); const calls = [];
  const replies = {
    snapshot: { documents: [{ documentURL: 0, title: 1, nodes: { parentIndex: [-1] }, layout: { nodeIndex: [], styles: [], bounds: [], text: [] } }], strings: ["https://site.test/", "Site"] },
    metrics: { cssContentSize: { width: 1000, height: 2000 }, cssVisualViewport: { pageX: 0, pageY: 40, clientWidth: 1000, clientHeight: 700 } },
    quads: [[1, 2, 3, 2, 3, 4, 1, 4]],
  };
  backend.send = async (method, params) => {
    calls.push({ method, params });
    const reply = params.functionDeclaration.includes("documents:") ? replies.snapshot : params.functionDeclaration.includes("cssVisualViewport") ? replies.metrics : params.functionDeclaration.includes("getClientRects()") && params.functionDeclaration.includes("JSON.stringify(Array.from") ? replies.quads : true;
    return { type: "success", result: { type: typeof reply === "boolean" ? "boolean" : "string", value: typeof reply === "boolean" ? reply : JSON.stringify(reply) } };
  };
  expect(await backend.command(4, "DOMSnapshot.captureSnapshot", { computedStyles: ["display"] })).toEqual(replies.snapshot);
  expect(await backend.command(4, "Page.getLayoutMetrics", {})).toEqual(replies.metrics);
  expect(await backend.command(4, "DOM.scrollIntoViewIfNeeded", { backendNodeId: 12 })).toEqual({});
  expect(await backend.command(4, "DOM.getContentQuads", { backendNodeId: 12 })).toEqual({ quads: replies.quads });
  expect(calls.every(({ method, params }) => method === "script.callFunction" && params.target.context === "owned" && params.target.sandbox === "opencode-read-view")).toBe(true);
  expect(calls.slice(2).map(({ params }) => params.arguments)).toEqual([[{ type: "number", value: 12 }], [{ type: "number", value: 12 }]]);
  backend.send = async () => ({ type: "exception", exceptionDetails: { text: "TypeError: boom" } });
  await expect(backend.command(4, "DOMSnapshot.captureSnapshot", {})).rejects.toThrow("Firefox read view failed: TypeError: boom");
});
