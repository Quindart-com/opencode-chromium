import assert from "node:assert/strict";
import { test } from "bun:test";
import vm from "node:vm";
import { createInteractionRuntime } from "../../src/browser/operations/interaction-runtime.ts";

// A focused textarea whose value an editor may rewrite after input, as virtual code editors do.
function editor(rewrite = value => value) {
  const textarea = {
    nodeType: 1, localName: "textarea", value: "", readOnly: false, isConnected: true, inert: false, parentElement: null,
    selectionStart: 0, selectionEnd: 0, getAttribute: () => null, matches: () => false, getRootNode: () => ({}),
  };
  const document = { activeElement: textarea };
  const context = vm.createContext({ document, window: { getSelection: () => null }, getSelection: () => null, Node: { ELEMENT_NODE: 1 },
    crypto, performance, MutationObserver: class { observe() {} disconnect() {} } });
  const sent = [];
  const runtime = createInteractionRuntime({
    cdp: async (_context, _tabId, method, params) => {
      sent.push(method);
      if (method === "Input.insertText") {
        assert.ok(params.text.isWellFormed(), "each wire chunk preserves Unicode characters");
        textarea.value = rewrite(textarea.value + params.text);
      }
    },
    runtimeEvaluate: async (_context, _tabId, expression) => vm.runInContext(expression, context),
  });
  return { runtime, textarea, sent };
}

const longText = "a".repeat(16383) + "🧪\n" + Array.from({ length: 1500 }, (_, i) => `\tconst row${i} = { id: ${i}, label: "fixture \\"${i}\\"" };`).join("\n");
const before = { kind: "textarea", value: "", selectionStart: 0, selectionEnd: 0, selectedText: "" };

test("long multiline text is sent in chunks and verified by exact readback", async () => {
  const { runtime, textarea, sent } = editor();
  const result = await runtime.fillFocusedEditable(null, 1, before, longText);
  assert.equal(textarea.value, longText);
  assert.equal(result.valueLength, longText.length);
  assert.equal(sent.filter(method => method === "Input.insertText").length, Math.ceil(longText.length / 16384));
});

for (const [method, detail] of [
  ["fillFocusedEditable", "the focused element holds 0 characters, expected " + longText.length],
  ["insertTextAndVerify", "focused element did not change"],
]) {
  test(method + " reports unknown when input leaves the focused element unchanged", async () => {
    const { runtime } = editor(() => "");
    await assert.rejects(() => runtime[method](null, 1, before, longText), {
      code: "INPUT_VERIFICATION_FAILED", executionState: "unknown", uncertain: true, retryable: false,
      message: "Error: Input verification failed: " + detail + ". The text was sent and the page may have accepted it; observe the editor before entering it again.",
    });
  });
}
