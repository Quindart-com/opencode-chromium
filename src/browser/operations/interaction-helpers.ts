import { pageStateSource } from "./page-state.ts";

export function interactionHelpersSource() {
  return `
    ${pageStateSource()}
    const describeElement = (element) => {
      if (!element || element.nodeType !== Node.ELEMENT_NODE) return 'none';
      const id = element.id ? '#' + element.id : '';
      const classes = element.classList?.length ? '.' + [...element.classList].slice(0, 3).join('.') : '';
      const text = (element.innerText || element.value || element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
      return '<' + element.localName + id + classes + '>' + (text ? ' "' + text + '"' : '');
    };

    const composedContains = (root, candidate) => {
      for (let node = candidate; node; node = node.parentElement || node.getRootNode?.().host || null) {
        if (node === root) return true;
      }
      return false;
    };

    const querySelectorStrict = (selector) => {
      let element;
      try {
        element = agentUnique(selector);
      } catch (error) {
        throw new Error('Invalid selector: ' + selector + ': ' + (error && error.message ? error.message : String(error)));
      }
      if (!element) throw new Error('No element matches selector: ' + selector);
      return element;
    };

    const nodeByIdStrict = (nodeId) => {
      const node = agentNodeById(nodeId);
      if (!node) throw new Error('Unknown DOM node id. Take a fresh browser_dom_snapshot first.');
      if (!node.isConnected) throw new Error('DOM node is detached. Take a fresh browser_dom_snapshot first.');
      return node;
    };

    const disabledReason = (element) => {
      for(let parent=element;parent;parent=parent.parentElement||parent.getRootNode?.().host) if(parent.inert) return 'element is inert';
      if (element.matches?.(':disabled')) return 'element is disabled';
      if (element.getAttribute('aria-disabled') === 'true') return 'element has aria-disabled=true';
      return null;
    };

    const editableKind = (element, includeSelect = false) => {
      if (!element || element.nodeType !== Node.ELEMENT_NODE) return null;
      const localName = element.localName;
      if (localName === 'textarea') return element.readOnly || disabledReason(element) ? null : 'textarea';
      if (localName === 'input') {
        const type = String(element.type || 'text').toLowerCase();
        const blocked = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']);
        if (blocked.has(type) || element.readOnly || disabledReason(element)) return null;
        return 'input';
      }
      if (includeSelect && localName === 'select') return disabledReason(element) ? null : 'select';
      if (element.isContentEditable) return disabledReason(element) ? null : 'contenteditable';
      return null;
    };

    const editableValue = (element, kind) => {
      if (kind === 'input' || kind === 'textarea' || kind === 'select') return String(element.value ?? '');
      return String(element.innerText || element.textContent || '');
    };

    const textHash = (value) => {
      let hash = 2166136261;
      for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
      }
      return (hash >>> 0).toString(16).padStart(8, '0');
    };

    const editableSnapshot = (element, kind) => {
      const value = editableValue(element, kind);
      const selection = window.getSelection();
      return {
        nodeId: agentNodeId(element),
        kind,
        tagName: element.localName,
        type: element.getAttribute('type'),
        value,
        valueHash: textHash(value),
        selectionStart: Number.isFinite(element.selectionStart) ? element.selectionStart : null,
        selectionEnd: Number.isFinite(element.selectionEnd) ? element.selectionEnd : null,
        selectedText: selection && selection.rangeCount ? String(selection.toString()) : '',
      };
    };

    const visibleRect = (element) => {
      if (!element.isConnected) throw new Error('Element is detached: ' + describeElement(element));
      const style = getComputedStyle(element);
      if (style.display === 'none') throw new Error('Element is not visible: display is none: ' + describeElement(element));
      if (style.visibility === 'hidden' || style.visibility === 'collapse') throw new Error('Element is not visible: visibility is ' + style.visibility + ': ' + describeElement(element));
      const virtualEditorInput = element.matches?.('textarea.inputarea, textarea[aria-label*="editor" i]') || Boolean(element.closest?.('.monaco-editor, [data-editor]'));
      if (Number(style.opacity) === 0 && !virtualEditorInput) throw new Error('Element is not visible: opacity is 0: ' + describeElement(element));

      let best = null;
      for (const rect of element.getClientRects()) {
        const left = Math.max(0, rect.left);
        const top = Math.max(0, rect.top);
        const right = Math.min(innerWidth, rect.right);
        const bottom = Math.min(innerHeight, rect.bottom);
        const width = right - left;
        const height = bottom - top;
        if (width <= 0 || height <= 0) continue;
        const area = width * height;
        if (!best || area > best.area) best = { left, top, right, bottom, width, height, area };
      }
      if (!best) throw new Error('Element has no visible viewport area: ' + describeElement(element));
      return best;
    };

    const assertPointerInteractable = (element) => {
      const reason = disabledReason(element);
      if (reason) throw new Error('Element is not interactable: ' + reason + ': ' + describeElement(element));
      const style = getComputedStyle(element);
      if (style.pointerEvents === 'none') throw new Error('Element is not clickable: pointer-events is none: ' + describeElement(element));
    };

    const pointerHit = (x, y) => {
      let hit = document.elementFromPoint(x, y);
      while (hit?.shadowRoot?.elementFromPoint) {
        const inner = hit.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      return hit;
    };

    const clickTarget = (element) => {
      assertPointerInteractable(element);
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const rect = visibleRect(element);
      const fractions = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75], [0.5, 0.2], [0.5, 0.8]];
      let coveredBy = null;
      const samples = [];
      for (const [fx, fy] of fractions) {
        const x = Math.floor(rect.left + Math.max(1, rect.width - 1) * fx);
        const y = Math.floor(rect.top + Math.max(1, rect.height - 1) * fy);
        const hit = pointerHit(x, y);
        if (hit && composedContains(element, hit)) {
          return { x, y, tagName: element.localName, text: (element.innerText || element.value || element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 160) };
        }
        coveredBy = hit;
        samples.push({ x, y, hit: hit ? agentNodeId(hit) : null });
      }
      agentFail('TARGET_OBSTRUCTED', 'Element is not clickable: safe click points are covered by ' + describeElement(coveredBy) + ': ' + describeElement(element), { target: agentNodeId(element), hit: coveredBy ? agentNodeId(coveredBy) : null, frameId: agentFrameId, documentId: agentState.documentId, samples });
    };

    // Keep ordinary activation inside the page. HTMLElement.click() preserves
    // the historical click behavior without sending a renderer-focusing CDP
    // mouse event through the browser widget.
    const backgroundClick = (element, point, options = {}) => {
      assertPointerInteractable(element);
      const button = options.button || 'left';
      const clickCount = Math.max(1, Math.floor(Number(options.clickCount) || 1));
      const buttonCode = button === 'right' ? 2 : button === 'middle' ? 1 : 0;
      const eventInit = (detail) => ({
        bubbles: true,
        cancelable: true,
        view: window,
        detail,
        screenX: Number(point?.x) || 0,
        screenY: Number(point?.y) || 0,
        clientX: Number(point?.x) || 0,
        clientY: Number(point?.y) || 0,
        button: buttonCode,
        buttons: button === 'right' ? 2 : button === 'middle' ? 4 : 1,
      });

      if (button === 'left') {
        // A scripted click skips the pointer's default focus step.
        const focusTextControl = options.focusTextControl && ['input', 'textarea'].includes(editableKind(element));
        if (focusTextControl) element.focus({ preventScroll: true });
        const activate = typeof element.click === 'function'
          ? () => element.click()
          : () => element.dispatchEvent(new MouseEvent('click', { ...eventInit(0), buttons: 0, composed: true }));
        for (let count = 1; count <= clickCount; count += 1) activate();
        if (clickCount > 1) element.dispatchEvent(new MouseEvent('dblclick', eventInit(clickCount)));
        if (focusTextControl && focusedEditableElement() !== element) {
          agentFail('TARGET_NOT_FOCUSABLE', 'The text control at the requested point did not retain keyboard focus.');
        }
      } else if (button === 'right') {
        element.dispatchEvent(new MouseEvent('contextmenu', eventInit(1)));
      } else {
        element.dispatchEvent(new MouseEvent('auxclick', eventInit(1)));
      }
    };

    const backgroundHover = (element, point) => {
      assertPointerInteractable(element);
      const eventInit = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: Number(point?.x) || 0,
        clientY: Number(point?.y) || 0,
        screenX: Number(point?.x) || 0,
        screenY: Number(point?.y) || 0,
        button: 0,
        buttons: 0,
      };
      element.dispatchEvent(new MouseEvent('mouseover', eventInit));
      element.dispatchEvent(new MouseEvent('mouseenter', { ...eventInit, bubbles: false }));
      element.dispatchEvent(new MouseEvent('mousemove', eventInit));
    };

    const hoverTarget = (element) => {
      assertPointerInteractable(element);
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const rect = visibleRect(element);
      const x = Math.floor(rect.left + Math.max(1, rect.width - 1) * 0.5);
      const y = Math.floor(rect.top + Math.max(1, rect.height - 1) * 0.5);
      return { x, y, tagName: element.localName, text: (element.innerText || element.value || element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 160) };
    };

    const deepActiveElement = () => {
      let active = document.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      return active;
    };

    const focusedEditableElement = (includeSelect = false) => {
      const active = deepActiveElement();
      if (editableKind(active, includeSelect)) return active;
      const selection = window.getSelection();
      let node = selection?.anchorNode;
      if (node && node.nodeType !== Node.ELEMENT_NODE) node = node.parentElement;
      const editable = node?.closest?.('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]');
      return editableKind(editable, includeSelect) ? editable : null;
    };

    const selectEditableText = (element, kind) => {
      element.focus({ preventScroll: true });
      if (kind === 'input' || kind === 'textarea') {
        element.select();
        return;
      }
      if (kind === 'contenteditable') {
        const range = document.createRange();
        range.selectNodeContents(element);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
    };

    const placeCursorAtEnd = (element, kind) => {
      element.focus({ preventScroll: true });
      if (kind === 'input' || kind === 'textarea') {
        const length = String(element.value ?? '').length;
        element.setSelectionRange(length, length);
        return;
      }
      if (kind === 'contenteditable') {
        const range = document.createRange();
        range.selectNodeContents(element);
        range.collapse(false);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
    };

    const prepareEditable = (element, options = {}) => {
      const kind = editableKind(element, Boolean(options.includeSelect));
      if (!kind) throw new Error('Element is not editable: ' + describeElement(element));
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      visibleRect(element);
      element.focus({ preventScroll: true });
      const active = deepActiveElement();
      if (!composedContains(element, active)) {
        throw new Error('Element could not be focused: ' + describeElement(element));
      }
      if (options.selectAll && kind !== 'select') selectEditableText(element, kind);
      if (options.cursorAtEnd && kind !== 'select') placeCursorAtEnd(element, kind);
      return editableSnapshot(active, editableKind(active, Boolean(options.includeSelect)) || kind);
    };

    const prepareFocus = element => {
      const reason = disabledReason(element);
      if (reason) agentFail(reason.includes('inert') ? 'TARGET_INERT' : 'TARGET_DISABLED', reason + ': ' + describeElement(element));
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      try { visibleRect(element); } catch(error) { agentFail('TARGET_HIDDEN', error.message); }
      element.focus({ preventScroll: true });
      if (deepActiveElement() !== element) agentFail('TARGET_NOT_FOCUSABLE', 'Element could not receive keyboard focus: ' + describeElement(element));
      return { focused: true, nodeId: agentNodeId(element), frameId: agentFrameId, tagName: element.localName, kind: editableKind(element, true), observation: agentObservation('focus') };
    };

    const setFocusedSelectValue = (value) => {
      const element = focusedEditableElement(true);
      const kind = editableKind(element, true);
      if (kind !== 'select') throw new Error('Focused element is not a select element');
      const option = [...element.options].find((item) => item.value === value || item.text.trim() === value);
      if (!option) throw new Error('No select option matches value or text: ' + value);
      element.value = option.value;
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      return editableSnapshot(element, kind);
    };
  `;
}

export function verifyClickPointExpression(point: { x: number; y: number; nodeId: string }, watch?: { token: string; button: number }) {
  return interactionExpression(`
    const { x, y, nodeId } = ${JSON.stringify(point)};
    const element = nodeByIdStrict(nodeId);
    assertPointerInteractable(element);
    if (!composedContains(element, pointerHit(x, y)))
      agentFail('TARGET_OBSTRUCTED', 'The target moved or became covered before the pointer press.');
    ${watch ? `
      const { token, button } = ${JSON.stringify(watch)};
      globalThis.__opencodePress?.controller.abort();
      const controller = new AbortController();
      const press = globalThis.__opencodePress = { token, controller, observed: false, matched: false };
      window.addEventListener('pointerdown', event => {
        if (!event.isTrusted || event.pointerType !== 'mouse' || event.button !== button ||
            Math.abs(event.clientX - x) >= 1 || Math.abs(event.clientY - y) >= 1) return;
        press.matched = !press.observed && event.composedPath().includes(element);
        press.observed = true;
      }, { capture: true, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) });
    ` : ""}
  `);
}

export function readClickPressExpression(token: string) {
  return `(() => {
    const press = globalThis.__opencodePress;
    if (press?.token !== ${JSON.stringify(token)}) return false;
    press.controller.abort();
    delete globalThis.__opencodePress;
    return press.matched;
  })()`;
}

export function interactionExpression(body: string) {
  return `(() => { ${interactionHelpersSource()} ${body}\n  })()`;
}

export function domNodeHoverTargetExpression(nodeId: string) {
  return interactionExpression(`return hoverTarget(nodeByIdStrict(${JSON.stringify(nodeId)}));`);
}

export function selectorHoverTargetExpression(selector: string) {
  return interactionExpression(`return hoverTarget(querySelectorStrict(${JSON.stringify(selector)}));`);
}

export function focusExpression(target: { nodeId?: string; selector?: string }) {
  return interactionExpression(`return prepareFocus(${target.nodeId ? `nodeByIdStrict(${JSON.stringify(target.nodeId)})` : `querySelectorStrict(${JSON.stringify(target.selector)})`});`);
}

export function selectionSnapshotExpression(verify = false) {
  return interactionExpression(`
    const element = focusedEditableElement(false);
    if (element) {
      const snapshot = editableSnapshot(element, editableKind(element));
      if (${verify} && ['input', 'textarea'].includes(snapshot.kind) && (snapshot.selectionStart !== 0 || snapshot.selectionEnd !== snapshot.value.length)) agentFail('INPUT_VERIFICATION_FAILED', 'Select-all did not select the editable value.');
      return snapshot;
    }
    const selectedText = String(window.getSelection() || '');
    if (${verify} && document.body?.innerText.trim() && !selectedText) agentFail('INPUT_VERIFICATION_FAILED', 'Select-all did not select page text.');
    return { kind: 'document', selectedLength: selectedText.length, verified: ${verify} };
  `);
}
