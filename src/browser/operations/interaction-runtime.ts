type ScrollSnapshot = { window: { scrollLeft: number; scrollTop: number }; target: { scrollLeft: number; scrollTop: number } | null };
import type { BrowserContext } from "../../core/tool-definition.ts";
import type { BrowserOperationDependencies as Dependencies } from "../operation-definition.ts";
import { keyDispatchEvents,parseKeyPress } from "../keyboard.ts";
import { record } from "../../shared/values.ts";
import { domNodeHoverTargetExpression,focusExpression,interactionExpression,selectionSnapshotExpression,selectorHoverTargetExpression } from './interaction-helpers.ts';

type EditableOptions = { selectAll?: boolean; cursorAtEnd?: boolean; includeSelect?: boolean };
type PointClickOptions = { button?: "left" | "middle" | "right"; editMode?: "append" | "replace" | "focus" };
type InputGestureStep = { method: string; commandParams: object; cursor?: unknown; delayMs?: number };

export function selectorClickTargetExpression(selector: string) {
  return interactionExpression(`return clickTarget(querySelectorStrict(${JSON.stringify(selector)}));`);
}

export function createInteractionRuntime(dependencies: Dependencies) {
  const { cdp, runtimeEvaluate, pointCursor, inputGesture, activate, finiteNumber, pageBackend, pointerInput, agentContextId } = dependencies;
function backgroundClickExpression(targetExpression: string, options: { button?: string; clickCount?: number; trusted?: boolean } = {}) {
  const clickOptions = {
    button: options.button ?? "left",
    clickCount: options.clickCount ?? 1,
  };
  return interactionExpression(`
    const element = ${targetExpression};
    const target = clickTarget(element);
    ${options.trusted ? "" : `backgroundClick(element, target, ${JSON.stringify(clickOptions)});`}
    return ${options.trusted ? "{ ...target, nodeId: agentNodeId(element) }" : "target"};
  `);
}

function domNodeClickExpression(nodeId: string, options: { trusted?: boolean } = {}) {
  return backgroundClickExpression(`nodeByIdStrict(${JSON.stringify(nodeId)})`, options);
}

function domNodeEditableExpression(nodeId: string, options: EditableOptions = {}) {
  return interactionExpression(`return prepareEditable(nodeByIdStrict(${JSON.stringify(nodeId)}), ${JSON.stringify(options)});`);
}

function pointInteractionExpression(x: number, y: number, dispatch: string, click: boolean, editMode?: PointClickOptions["editMode"]) {
  finiteNumber(x, "x");
  finiteNumber(y, "y");
  return interactionExpression(`
    const point = { x: ${JSON.stringify(x)}, y: ${JSON.stringify(y)} };
    const element = ${click ? "pointerHit(point.x, point.y)" : "document.elementFromPoint(point.x, point.y)"};
    if (!element) agentFail('TARGET_NOT_FOUND', 'No element at the viewport point. Refresh the visual map and check the selected frame.');
    ${click ? "if (element.matches('iframe,frame')) agentFail('FRAME_TARGET_REQUIRED', 'Choose a frameId from frames.list before interacting with embedded controls.');" : ""}
    assertPointerInteractable(element);
    visibleRect(element);
    ${editMode ? `const editable = element.closest('input,textarea,[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"],select') ?? element.closest('label')?.control;
    if (!editableKind(editable, ${editMode !== "append"}))
      agentFail('ELEMENT_NOT_INTERACTABLE', 'Viewport point does not identify an editable control. Refresh the visual map and choose the editor.');
    const editableNodeId = agentNodeId(editable);` : ""}
    ${dispatch}
    return {
      x: point.x,
      y: point.y,
      ${click && !dispatch ? "nodeId: agentNodeId(element)," : ""}
      ${editMode ? "editableNodeId," : ""}
      tagName: element.localName,
      text: (element.innerText || element.value || element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 160),
    };
  `);
}

function clickAtPointExpression(x: number, y: number, options: PointClickOptions & { trusted?: boolean; clickCount?: number } = {}) {
  const clickOptions = { button: options.button ?? "left", clickCount: options.clickCount ?? 1 };
  const dispatch = options.trusted ? "" : `${options.editMode ? "editable.focus({ preventScroll: true });" : ""}
    backgroundClick(element, point, ${JSON.stringify(clickOptions)});`;
  return pointInteractionExpression(x, y, dispatch, true, options.editMode);
}

function hoverAtPointExpression(x: number, y: number) {
  return pointInteractionExpression(x, y, "backgroundHover(element, point);", false);
}

function locatorTextExpression(target: { nodeId?: string; selector?: string }) {
  const lookup = target.nodeId
    ? `agentNodeById(${JSON.stringify(target.nodeId)})`
    : `agentUnique(${JSON.stringify(target.selector)})`;
  return interactionExpression(`
    const element = ${lookup};
    const value = element.matches('input[type="password"],input[type="file"],input[autocomplete="one-time-code"],input[autocomplete^="cc-"]') ? '' : element.value;
    return { text: (element.innerText || value || element.textContent || '').trim(), observation: agentObservation(${JSON.stringify(target.nodeId ? "node" : "selector")}) };
  `);
}

function focusedEditableSnapshotExpression(options: { includeSelect?: boolean; nodeId?: string; selectAll?: boolean } = {}) {
  return interactionExpression(`
    const element = ${options.nodeId ? "deepActiveElement()" : `focusedEditableElement(${Boolean(options.includeSelect)})`};
    if (!element) throw new Error('No editable element is focused');
    const kind = editableKind(element, ${JSON.stringify(Boolean(options.includeSelect))});
    if (!kind) throw new Error('Focused element is not text-editable');
    ${options.nodeId ? `if (agentNodeId(element) !== ${JSON.stringify(options.nodeId)})
      throw new Error('Pointer input did not focus the intended editable control');` : ""}
    ${options.selectAll ? "if (kind !== 'select') selectEditableText(element, kind);" : ""}
    return editableSnapshot(element, kind);
  `);
}

// The cursor lands on the element a typing action will change, so the pointer
// is not left somewhere else while text appears.
function focusedEditableTargetExpression() {
  return interactionExpression(`
    const element = focusedEditableElement(false);
    return element ? hoverTarget(element) : null;
  `);
}

function verifyFocusedEditableExpression(before: unknown, options: { insertedText?: string; expectedValue?: string; includeSelect?: boolean } = {}) {
  return interactionExpression(`
    const before = ${JSON.stringify(before)};
    const expectedValue = ${JSON.stringify(options.expectedValue)};
    const insertedText = ${JSON.stringify(options.insertedText ?? "")};
    const element = focusedEditableElement(${JSON.stringify(Boolean(options.includeSelect))});
    if (!element) throw new Error('No editable element is focused after input');
    const kind = editableKind(element, ${JSON.stringify(Boolean(options.includeSelect))});
    const after = editableSnapshot(element, kind);
    if (before.nodeId && after.nodeId !== before.nodeId)
      throw new Error('Input verification failed: focus moved to another editable element');
    if (expectedValue !== undefined && after.value !== expectedValue) {
      throw new Error('Input verification failed: the focused element holds ' + after.value.length + ' characters, expected ' + expectedValue.length);
    }
    if (expectedValue === undefined && insertedText.length > 0 && after.value === before.value && after.selectionStart === before.selectionStart && after.selectionEnd === before.selectionEnd && after.selectedText === before.selectedText) {
      throw new Error('Input verification failed: focused element did not change');
    }
    return after;
  `);
}

function setFocusedSelectValueExpression(value: string) {
  return interactionExpression(`return setFocusedSelectValue(${JSON.stringify(value)});`);
}

// Chooses between the in-page click (dom) and trusted debugger mouse input
// (pointer) and reports which route ran. Firefox always dispatches trusted input.
async function performClick(context: BrowserContext, tabId: number, expression: (trusted: boolean) => string, options: { button?: "left" | "middle" | "right"; clickCount?: number } = {}) {
  const route = await pointerInput.route(context, tabId);
  const gecko = await pointerInput.isGecko(context);
  if (route === "pointer" && !gecko) return { point: await pointerInput.click(context, tabId, expression, options), inputRoute: "pointer" as const };
  return { point: await pageBackend.click(context, tabId, expression, options), inputRoute: gecko ? "pointer" as const : "dom" as const };
}

// In pointer mode a text target is focused with a trusted click, like a person
// would, before the helper focuses and prepares it. Selects are left alone so no
// native popup opens.
async function focusWithPointer(context: BrowserContext, tabId: number, expression: (trusted: boolean) => string) {
  if (await pointerInput.route(context, tabId) !== "pointer" || await pointerInput.isGecko(context)) return false;
  let skipped = false;
  await pointerInput.click(context, tabId, expression, { skip: (point: Record<string, unknown>) => {
    skipped = point.tagName === "select";
    return skipped;
  } });
  return !skipped;
}

async function clickPoint(context: BrowserContext, tabId: number, x: number, y: number, options: PointClickOptions = {}) {
  finiteNumber(x, "x");
  finiteNumber(y, "y");
  await activate(context, tabId);
  return performClick(context, tabId, trusted => clickAtPointExpression(x, y, { ...options, trusted }), { button: options.button });
}

async function hoverPoint(context: BrowserContext, tabId: number, x: number, y: number) {
  finiteNumber(x, "x");
  finiteNumber(y, "y");
  await activate(context, tabId);
  if (await pointerInput.route(context, tabId) === "pointer" && !await pointerInput.isGecko(context)) {
    const resolved = await runtimeEvaluate(context, tabId, clickAtPointExpression(x, y, { trusted: true })).catch(() => null);
    if (resolved) return { point: await pointerInput.hover(context, tabId, resolved), inputRoute: "pointer" as const };
  }
  const point = await pageBackend.hover(context, tabId, await runtimeEvaluate(context, tabId, hoverAtPointExpression(x, y), { userGesture: false }));
  return { point, inputRoute: await pointerInput.isGecko(context) ? "pointer" as const : "dom" as const };
}

async function insertTextAndVerify(context: BrowserContext, tabId: number, before: unknown, text: string, options: { expectedValue?: string; includeSelect?: boolean } = {}) {
  const chunkSize = 16384;
  const nodeId = record(before).nodeId;
  let offset = 0;
  try {
    while (offset < text.length) {
      let end = Math.min(offset + chunkSize, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
      await cdp(context, tabId, "Input.insertText", { text: text.slice(offset, end) });
      offset = end;
      if (offset < text.length && nodeId) await runtimeEvaluate(context, tabId, interactionExpression(`
        const element = focusedEditableElement();
        if (!element || agentNodeId(element) !== ${JSON.stringify(nodeId)})
          throw new Error('Input stopped because focus moved to another element');
      `));
    }
    return await runtimeEvaluate(context, tabId, verifyFocusedEditableExpression(before, {
      insertedText: text,
      expectedValue: options.expectedValue,
      includeSelect: options.includeSelect,
    }));
  } catch (error) {
    if (!offset) throw error;
    // The text was already sent. An editor that keeps its own model can accept it
    // while the focused element reads back differently, so the outcome is unknown.
    const message = error instanceof Error ? error.message : String(error);
    throw Object.assign(new Error(`${message}. The text was sent and the page may have accepted it; observe the editor before entering it again.`, { cause: error }), {
      code: "INPUT_VERIFICATION_FAILED", executionState: "unknown", uncertain: true, retryable: false,
    });
  }
}

async function fillFocusedEditable(context: BrowserContext, tabId: number, before: { kind: string; value: string }, value: string) {
  if (before.kind === "select") {
    const after = await runtimeEvaluate(context, tabId, setFocusedSelectValueExpression(value));
    return { filled: true, tabId, kind: after.kind, value: after.value, valueLength: after.value.length, valueHash: after.valueHash };
  }

  if (value.length === 0 && before.value.length > 0) {
    const parsed = parseKeyPress("Backspace");
    let dispatched = false;
    try {
      for (const event of keyDispatchEvents(parsed)) {
        await cdp(context, tabId, "Input.dispatchKeyEvent", event);
        dispatched = true;
      }
      const after = await runtimeEvaluate(context, tabId, verifyFocusedEditableExpression(before, { expectedValue: "" }));
      return { filled: true, tabId, kind: after.kind, valueLength: after.value.length, valueHash: after.valueHash };
    } catch (error) {
      if (!dispatched) throw error;
      throw Object.assign(new Error("Backspace was dispatched, but clearing the editor could not be verified. Observe the editor before trying again.", { cause: error }), {
        code: "INPUT_VERIFICATION_FAILED", executionState: "unknown", uncertain: true, retryable: false,
      });
    }
  }

  const after = await insertTextAndVerify(context, tabId, before, value, { expectedValue: value });
  return { filled: true, tabId, kind: after.kind, valueLength: after.value.length, valueHash: after.valueHash };
}

async function pressKey(context: BrowserContext, tabId: number, key: string, target: { nodeId?: string; selector?: string } = {}) {
  const parsed = parseKeyPress(key);
  await activate(context, tabId);
  if (parsed.selectAll) await runtimeEvaluate(context, tabId, selectionSnapshotExpression());

  const steps: InputGestureStep[] = [];
  if (target.nodeId || target.selector) {
    // The focus helper resolves node ids registered in the agent world.
    const contextId = await agentContextId(context, tabId).catch(() => null);
    steps.push({ method: "Runtime.evaluate", commandParams: { expression: focusExpression(target), returnByValue: true, ...(contextId === null ? {} : { contextId }) } });
  }
  steps.push(...keyDispatchEvents(parsed).map(event => ({ method: "Input.dispatchKeyEvent", commandParams: event })));
  await inputGesture(context, tabId, steps, Math.max(1, (context.deadlineAt ?? Date.now() + 10000) - Date.now()));

  const after = parsed.selectAll
    ? await runtimeEvaluate(context, tabId, selectionSnapshotExpression(true))
    : null;

  return { pressed: key, tabId, parsed: { key: parsed.primary.key, code: parsed.primary.code, modifiers: parsed.modifiers }, verification: after };
}

function sleep(ms: number|undefined) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function scrollPoint(context: BrowserContext, tabId: number, x: number | undefined, y: number | undefined) {
  if (x !== undefined) finiteNumber(x, "x");
  if (y !== undefined) finiteNumber(y, "y");

  if (x !== undefined && y !== undefined) return { x, y };

  const viewport = await runtimeEvaluate(
    context,
    tabId,
    "({ width: window.innerWidth || 800, height: window.innerHeight || 600 })",
    { timeoutMs: 3000, runtimeTimeoutMs: 1000 },
  ).catch(() => ({ width: 800, height: 600 }));
  return {
    x: x ?? Math.max(1, Math.floor((viewport.width ?? 800) / 2)),
    y: y ?? Math.max(1, Math.floor((viewport.height ?? 600) / 2)),
  };
}

function scrollSnapshotExpression(x: number, y: number, offset?: { x: number; y: number }) {
  const action = offset ? `
    const before = snapshot();
    const target = scrollTarget();
    const options = { left: ${JSON.stringify(offset.x)}, top: ${JSON.stringify(offset.y)}, behavior: "auto" };
    if (target === root) window.scrollBy(options);
    else target.scrollBy(options);
    return { before, after: snapshot() };
  ` : "return snapshot();";
  return `(() => {
    const point = { x: ${JSON.stringify(x)}, y: ${JSON.stringify(y)} };
    const root = document.scrollingElement || document.documentElement;
    const metrics = (element) => ({
      tag: element === root ? "window" : element.tagName,
      id: element === root ? null : (element.id || null),
      className: element === root ? null : (typeof element.className === "string" ? element.className.slice(0, 120) : null),
      scrollLeft: element === root ? window.scrollX : element.scrollLeft,
      scrollTop: element === root ? window.scrollY : element.scrollTop,
      scrollWidth: element.scrollWidth,
      scrollHeight: element.scrollHeight,
      clientWidth: element === root ? window.innerWidth : element.clientWidth,
      clientHeight: element === root ? window.innerHeight : element.clientHeight,
    });
    const isScrollable = (element) => {
      if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
      const style = getComputedStyle(element);
      const overflowY = style.overflowY;
      const overflowX = style.overflowX;
      const canY = /(auto|scroll|overlay)/.test(overflowY) && element.scrollHeight > element.clientHeight + 1;
      const canX = /(auto|scroll|overlay)/.test(overflowX) && element.scrollWidth > element.clientWidth + 1;
      return canY || canX;
    };
    const scrollTarget = () => {
      for (let element = document.elementFromPoint(point.x, point.y); element; element = element.parentElement) {
        if (isScrollable(element)) return element;
      }
      return root;
    };
    const snapshot = () => ({ point, window: metrics(root), target: metrics(scrollTarget()) });
    ${action}
  })()`;
}

function didScroll(before: ScrollSnapshot, after: ScrollSnapshot) {
  return before?.window?.scrollLeft !== after?.window?.scrollLeft
    || before?.window?.scrollTop !== after?.window?.scrollTop
    || before?.target?.scrollLeft !== after?.target?.scrollLeft
    || before?.target?.scrollTop !== after?.target?.scrollTop;
}

async function scrollTab(context: BrowserContext, tabId: number, args: { scrollX: number; scrollY: number; x?: number; y?: number }) {
  finiteNumber(args.scrollX, "scrollX");
  finiteNumber(args.scrollY, "scrollY");
  await activate(context, tabId);
  const point = await scrollPoint(context, tabId, args.x, args.y);
  await pointCursor(context, tabId, point, "scroll");
  const before = await runtimeEvaluate(context, tabId, scrollSnapshotExpression(point.x, point.y), { timeoutMs: 3000, runtimeTimeoutMs: 1000 });
  if (args.scrollX === 0 && args.scrollY === 0) {
    return { scrolled: false, fallbackUsed: false, tabId, ...point, scrollX: args.scrollX, scrollY: args.scrollY, before, after: before };
  }

  const result = await runtimeEvaluate(context, tabId, scrollSnapshotExpression(point.x, point.y, { x: args.scrollX, y: args.scrollY }), {
    timeoutMs: 3000,
    runtimeTimeoutMs: 1000,
    userGesture: false,
  });
  return { scrolled: didScroll(result.before, result.after), fallbackUsed: true, tabId, ...point, scrollX: args.scrollX, scrollY: args.scrollY, before, after: result.after };
}

  return { performClick, focusWithPointer, domNodeClickExpression, domNodeHoverTargetExpression, domNodeEditableExpression, clickAtPointExpression, selectorHoverTargetExpression, locatorTextExpression, focusedEditableSnapshotExpression, focusedEditableTargetExpression, clickPoint, hoverPoint, insertTextAndVerify, fillFocusedEditable, pressKey, sleep, scrollTab };
}
