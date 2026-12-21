import assert from "node:assert/strict";
import vm from "node:vm";
import { test } from "bun:test";
import { createInteractionRuntime, selectorClickTargetExpression } from "../../src/browser/operations/interaction-runtime.ts";
import { createInspectionOperations } from "../../src/browser/operations/operation-groups/inspection.ts";
import { createInputOperations } from "../../src/browser/operations/operation-groups/input.ts";
import { pageStateSource } from "../../src/browser/operations/page-state.ts";
import { pageException } from "../../src/shared/page-error.ts";

function element(text) {
  return {
    isConnected: true, localName: "div", innerText: text, matches: () => false, getAttribute: () => null,
    getClientRects: () => [{ left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }],
    scrollIntoView() {},
  };
}

function fixture() {
  const first = element("First result");
  const second = element("Second result");
  let hits = [first, second];
  const document = {
    querySelectorAll(selector) {
      if (selector === "[") throw new SyntaxError("Malformed selector");
      if (selector === ".result") return hits;
      return [];
    },
    elementFromPoint: () => hits[0],
  };
  for (const entry of hits) entry.ownerDocument = document;
  const world = vm.createContext({
    window: {}, document, first, second, performance, innerWidth: 200, innerHeight: 100, Node: { ELEMENT_NODE: 1 },
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    MutationObserver: class { observe() {} },
  });
  const evaluate = async (_context, _tabId, expression) => {
    try { return vm.runInContext(expression, world); }
    catch (error) { throw pageException({ exception: { description: String(error) } }); }
  };
  return { first, second, document, evaluate, changeHits: entries => { hits = entries; } };
}

test("generic selector resolution preserves ambiguous, missing, and invalid errors", async () => {
  const { evaluate } = fixture();
  for (const [selector, code] of [[".result", "AMBIGUOUS_TARGET"], [".missing", "TARGET_NOT_FOUND"], ["[", "INVALID_SELECTOR"]]) {
    await assert.rejects(evaluate({}, 1, selectorClickTargetExpression(selector)), { code, executionState: "not_started", uncertain: false });
  }
});

test("locator text honors a node ID when its selector is ambiguous and fails when the node detaches", async () => {
  const { second, evaluate } = fixture();
  const nodeId = await evaluate({}, 1, `(() => { ${pageStateSource()} return agentNodeId(second); })()`);
  const runtime = createInteractionRuntime({});
  const operations = createInspectionOperations({ ...runtime, runtimeEvaluate: evaluate });
  const read = async () => JSON.parse(await operations.browser_locator_text.execute({ tabId: 1, nodeId, selector: ".result" }, {}));
  assert.equal((await read()).text, "Second result");
  second.isConnected = false;
  await assert.rejects(read(), { code: "STALE_TARGET" });
});

test("a cursor-time replacement cannot redirect a named click", async () => {
  const { first, second, evaluate, changeHits } = fixture();
  changeHits([first]);
  let clicked = false;
  second.click = () => { clicked = true; };
  const runtime = createInteractionRuntime({});
  const { browser_locator_click } = createInspectionOperations({
    ...runtime,
    activate: async () => {},
    runtimeEvaluate: evaluate,
    pointCursor: async () => {
      first.isConnected = false;
      changeHits([second]);
    },
    performClick: async (context, tabId, expression) => ({
      point: await evaluate(context, tabId, expression(false)),
      inputRoute: "dom",
    }),
  });
  await assert.rejects(browser_locator_click.execute({ tabId: 1, selector: ".result" }, {}), { code: "STALE_TARGET" });
  assert.equal(clicked, false);
});

test("point typing never types into another editor when a click handler moves focus", async () => {
  const { first, second, document, evaluate } = fixture();
  for (const input of [first, second]) {
    Object.assign(input, {
      localName: "textarea", nodeType: 1, closest: () => input,
      focus: () => { document.activeElement = input; },
    });
  }
  first.click = () => second.focus();
  let sent = false;
  const runtime = createInteractionRuntime({
    activate: async () => {},
    finiteNumber: () => {},
    runtimeEvaluate: evaluate,
    cdp: async () => { sent = true; },
    pointerInput: { route: async () => "dom", isGecko: async () => false },
    pageBackend: { click: async (context, tabId, expression) => evaluate(context, tabId, expression(false)) },
  });
  const { browser_point_type } = createInputOperations({ ...runtime, runtimeEvaluate: evaluate });
  await assert.rejects(browser_point_type.execute({ tabId: 1, x: 10, y: 10, text: "Draft", mode: "append" }, {}),
    { code: "INPUT_VERIFICATION_FAILED", uncertain: true, retryable: false });
  assert.equal(document.activeElement, second);
  assert.equal(sent, false);
});
