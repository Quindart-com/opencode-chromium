import assert from "node:assert/strict";
import { test } from "bun:test";
import vm from "node:vm";
import { interactionHelpersSource } from "../../src/browser/operations/interaction-helpers.ts";

class FakeMouseEvent {
  constructor(type, init) { Object.assign(this, init, { type }); }
}

function clickRef({ tag, click, count, disabled }) {
  const rect = { left: 10, top: 10, right: 210, bottom: 42, width: 200, height: 32 };
  const direct = [], bubbled = [];
  let nativeCalls = 0;
  const document = { elementFromPoint: () => child };
  const window = { innerWidth: 800, innerHeight: 600 };
  function element(localName, parentElement = null) {
    return {
      localName, parentElement, nodeType: 1, ownerDocument: document, isConnected: true,
      getAttribute: name => (disabled && name === "aria-disabled" ? "true" : null),
      matches: () => false, getRootNode: () => ({}), scrollIntoView() {}, getClientRects: () => [rect],
      dispatchEvent({ type, bubbles, composed, detail }) {
        const event = { type, target: this.localName, composed, detail };
        direct.push(event);
        if (bubbles && this.parentElement) bubbled.push(event);
      },
    };
  }
  const parent = element("section"), row = element(tag, parent), child = element("path", row);
  if (click === "native") {
    row.click = function () {
      nativeCalls++;
      this.dispatchEvent(new FakeMouseEvent("click", { bubbles: true, composed: true, detail: 0 }));
    };
  } else if (click === "shadowed") row.click = "not a method";
  const context = vm.createContext({
    document, window, ...window, Node: { ELEMENT_NODE: 1 }, MouseEvent: FakeMouseEvent,
    getComputedStyle: () => ({ pointerEvents: "auto", visibility: "visible", display: "block", opacity: "1" }),
    __agentBrowserPageState: { document, documentId: "fixture", nodes: new Map([["row", row]]) },
  });
  const run = () => vm.runInContext(`(() => {
    ${interactionHelpersSource()}
    const row = nodeByIdStrict('row');
    const target = clickTarget(row);
    backgroundClick(row, target, { button: 'left', clickCount: ${count ?? 1} });
    return target.tagName;
  })()`, context);
  return { run, direct, bubbled, nativeCalls: () => nativeCalls };
}

for (const fixture of [
  { name: "HTML row uses its native click", tag: "div", click: "native", details: [0] },
  { name: "SVG ref without click() gets a composed click on the SVG", tag: "svg", details: [0] },
  { name: "non-function click property gets two clicks and a dblclick", tag: "svg", click: "shadowed", count: 2, details: [0, 0, 2] },
  { name: "aria-disabled SVG rejects the click", tag: "svg", disabled: true, details: [] },
]) {
  test(fixture.name, () => {
    const { run, direct, bubbled, nativeCalls } = clickRef(fixture);
    if (fixture.disabled) assert.throws(run, /aria-disabled/);
    else assert.equal(run(), fixture.tag);
    const expected = fixture.details.map(detail => ({
      target: fixture.tag, type: detail ? "dblclick" : "click", composed: detail ? undefined : true, detail,
    }));
    assert.deepEqual(direct, expected);
    assert.deepEqual(bubbled, expected);
    assert.equal(nativeCalls(), fixture.click === "native" ? 1 : 0);
  });
}
