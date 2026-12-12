import assert from "node:assert/strict";
import { test } from "bun:test";
import { FrameRouting } from "../../extension-src/entrypoints/background/frame-routing.ts";
import { FirefoxFrameRouting } from "../../extension-src/entrypoints/background/firefox-frame-routing.ts";

const tree = { frame: { id: "root", url: "https://parent.test" }, childFrames: [
  { frame: { id: "first", url: "https://embedded.test" } }, { frame: { id: "second", url: "https://embedded.test" } },
] };

test("Chromium routes duplicate-URL frames and their object references to owned child sessions", async () => {
  const calls = [];
  const router = new FrameRouting(async (tab, method, params, timeout, session) => {
    calls.push({ tab, method, params, session });
    if (method === "Page.getFrameTree") return { frameTree: session ? tree.childFrames[1] : tree };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 4 };
    if (method === "Runtime.evaluate") return { result: { objectId: "owned-child-node" } };
    return {};
  });
  router.event({ tabId: 1 }, "Target.attachedToTarget", { sessionId: "child-session", targetInfo: { type: "iframe" } });
  await router.command(1, "Runtime.evaluate", { expression: "document.querySelector('input')" }, "second", () => {}, 1000);
  await router.command(1, "DOM.describeNode", { objectId: "owned-child-node" }, undefined, () => {}, 1000);
  assert.equal(calls.find(call => call.method === "Runtime.evaluate").session, "child-session");
  assert.equal(calls.find(call => call.method === "Runtime.evaluate").params.contextId, 4);
  assert.equal(calls.find(call => call.method === "DOM.describeNode").session, "child-session");
  await assert.rejects(router.command(1, "Runtime.evaluate", { expression: "1", contextId: "frame-context:second:3" }, undefined, () => {}, 1000), { code: "STALE_TARGET" });
  await assert.rejects(router.command(1, "Runtime.evaluate", { expression: "1" }, "missing", () => {}, 1000), { code: "FRAME_NOT_FOUND" });
});

test("expired frame discovery never dispatches its delayed mutation", async () => {
  const calls = [];
  const router = new FrameRouting(async (tab, method) => {
    calls.push(method);
    await new Promise(resolve => setTimeout(resolve, 30));
    return { frameTree: tree };
  });
  await assert.rejects(router.command(1, "Runtime.evaluate", { expression: "document.body.click()" }, "first", () => {}, 5), { code: "TIMEOUT" });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(calls, ["Page.getFrameTree"]);
});

test("Firefox applies the selected frame policy before acting and refuses arbitrary contexts", async () => {
  const calls = [];
  const router = new FirefoxFrameRouting(async (tab, method, params) => {
    calls.push({ method, params });
    return method === "Page.getFrameTree" ? { frameTree: tree } : { result: { value: 1 } };
  });
  await assert.rejects(router.command(1, "Runtime.evaluate", { expression: "1" }, "second", url => { if (url.includes("embedded")) throw Error("blocked origin"); }, 1000), /blocked origin/);
  assert.equal(calls.some(call => call.method === "Runtime.evaluate"), false);
  await assert.rejects(router.command(1, "Runtime.evaluate", { contextId: "unowned", expression: "1" }, undefined, () => {}, 1000), { code: "UNSUPPORTED_FRAME" });
  await router.command(1, "Runtime.evaluate", { expression: "1", agentFrameId: "untrusted" }, "first", () => {}, 1000);
  assert.equal(calls.at(-1).params.agentFrameId, "first");
});

test("the runtime's top-level helper world may be addressed only by contexts the router created", async () => {
  const calls = [];
  const router = new FrameRouting(async (tab, method, params) => {
    calls.push({ method, params });
    if (method === "Page.getFrameTree") return { frameTree: tree };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 17 };
    return { result: { value: 1 } };
  });
  const world = await router.command(1, "Page.createIsolatedWorld", { frameId: "main", worldName: "opencode-agent" }, undefined, () => {}, 1000);
  assert.equal(world.executionContextId, 17);
  assert.deepEqual(calls.map(call => call.method), ["Page.getFrameTree", "Page.createIsolatedWorld"]);
  assert.deepEqual(calls[1].params, { frameId: "root", worldName: "opencode-agent", grantUniveralAccess: false });
  await router.command(1, "Runtime.evaluate", { expression: "1", contextId: 17 }, undefined, () => {}, 1000);
  assert.equal(calls.at(-1).params.contextId, 17);
  await assert.rejects(router.command(1, "Runtime.evaluate", { expression: "1", contextId: 99 }, undefined, () => {}, 1000), { code: "UNSUPPORTED_FRAME" });
  // A child frame id never yields a numeric main-frame context.
  const child = await router.command(1, "Page.createIsolatedWorld", { frameId: "first", worldName: "opencode-agent" }, undefined, () => {}, 1000);
  assert.equal(typeof child.executionContextId, "string");
  router.event({ tabId: 1 }, "Page.frameNavigated", { frame: { id: "root" } });
  const count = calls.length;
  await assert.rejects(router.command(1, "Runtime.evaluate", { expression: "1", contextId: 17 }, undefined, () => {}, 1000), {
    code: "STALE_CONTEXT", executionState: "not_started", uncertain: false,
  });
  assert.equal(calls.length, count);
});

for (const frameId of ["main", "root"]) {
  test(`helper-world setup for ${frameId} stops when the tab changes owners`, async () => {
    let ownerId = "requesting-session";
    const calls = [];
    const router = new FrameRouting(async (_tab, method, _params, dispatch) => {
      if (dispatch.ownerId && dispatch.ownerId !== ownerId) throw Object.assign(new Error("Debugger unattached for this session"), { code: "DEBUGGER_DETACHED" });
      calls.push([method, dispatch.ownerId]);
      ownerId = "next-session";
      return { frameTree: tree };
    });
    await assert.rejects(router.command(1, "Page.createIsolatedWorld", { frameId, worldName: "opencode-agent" }, undefined, () => {}, {
      ownerId, deadlineAt: Date.now() + 1000,
    }), { code: "DEBUGGER_DETACHED" });
    assert.deepEqual(calls, [["Page.getFrameTree", "requesting-session"]]);
  });
}
