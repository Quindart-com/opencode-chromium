import assert from "node:assert/strict";
import vm from "node:vm";
import { test } from "bun:test";
import {
  pageInspectExpression,
  pageSearchUnitsExpression,
  visualMapExpression,
} from "../../src/browser/operations/index.ts";

test("search, inspection, and the visual map agree on the same control and accessible name", () => {
  const box = { x: 10, y: 10, left: 10, top: 10, right: 90, bottom: 30, width: 80, height: 20 };
  const labels = new Map([
    ["label-action", { innerText: " Save\n " }],
    ["label-object", { innerText: " account\t settings " }],
  ]);
  const document = {
    title: "Settings",
    getElementById: id => labels.get(id) ?? null,
    querySelectorAll: selector => {
      if (selector === "#save") return [save];
      if (selector === "#cancel") return [cancel];
      return selector.startsWith("a,button,") ? [cancel, save] : [];
    },
  };
  const button = (id, innerText, attributes = {}) => ({
    id, innerText, localName: "button", nodeType: 1, isConnected: true,
    ownerDocument: document, children: [],
    matches: selector => selector.split(",").includes("button"),
    closest: () => null,
    getAttribute: name => attributes[name] ?? null,
    getClientRects: () => [box],
    getBoundingClientRect: () => box,
    querySelectorAll: () => [],
    compareDocumentPosition: other => id === "cancel" && other.id === "save" ? 4 : 2,
  });
  const cancel = button("cancel", "Cancel");
  const save = button("save", "Submit\t\n changes", { "aria-labelledby": "label-action\t\n label-object" });
  const context = vm.createContext({
    document, window: {}, location: { href: "https://fixture.test/settings" },
    innerWidth: 640, innerHeight: 480, scrollX: 0, scrollY: 0, performance,
    Node: { ELEMENT_NODE: 1, DOCUMENT_POSITION_FOLLOWING: 4 },
    CSS: { escape: value => value },
    MutationObserver: class { observe() {} },
    getComputedStyle: () => ({ display: "inline-block", visibility: "visible", opacity: "1" }),
  });
  const evaluate = expression => vm.runInContext(expression, context);

  const search = evaluate(pageSearchUnitsExpression());
  assert.equal(search.units.length, 2);
  const match = search.units.find(unit => unit.selector === "#save");
  assert.equal(match.name, "Save account settings");
  assert.equal(match.text, "Submit changes");

  const fromSelector = evaluate(pageInspectExpression({ selector: "#save" }));
  const fromNode = evaluate(pageInspectExpression({ nodeId: match.node_id, selector: "#cancel" }));
  for (const inspection of [fromSelector, fromNode]) {
    assert.equal(inspection.target.node_id, match.node_id);
    assert.equal(inspection.target.name, "Save account settings");
    assert.equal(inspection.target.text, "Submit changes");
  }
  const visual = evaluate(visualMapExpression({ query: "save account settings", maxResults: 1 }));
  assert.equal(visual.totalCandidates, 2);
  assert.equal(visual.truncated, true);
  assert.equal(visual.elements[0].node_id, match.node_id);
  assert.equal(visual.elements[0].label, "Save account settings");
});
