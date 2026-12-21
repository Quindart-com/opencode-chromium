/** Shared by every page expression. Handles are opaque and never recycled. */
export function pageStateSource() {
  return `
    const agentFail = (code, message, details) => { throw new Error('[' + code + '] ' + message + (details ? '\\n[DETAILS]' + JSON.stringify(details) : '')); };
    const agentFrameId = globalThis.__agentBrowserFrameId || 'main';
    let agentState = globalThis.__agentBrowserPageState;
    if (!agentState || agentState.document !== document) {
      const documentId = globalThis.crypto?.getRandomValues && typeof btoa === 'function'
        ? btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))).replaceAll('+', '-').replaceAll('/', '_').slice(0, -2)
        : globalThis.crypto?.randomUUID?.() || (performance.timeOrigin + '-' + Math.random().toString(36).slice(2));
      agentState = { document, documentId, nodes: new Map(), ids: new WeakMap(), next: 1, revision: 0, changedAt: performance.now() };
      const relevant = node => {
        const element = node?.nodeType === 1 ? node : node?.parentElement;
        return !element?.closest?.('[data-opencode-cursor], #opencode-agent-cursor-root, [data-opencode-overlay]');
      };
      agentState.observer = new MutationObserver(records => {
        if (records.some(record => relevant(record.target) && (record.type !== 'childList' || [...record.addedNodes, ...record.removedNodes].some(relevant)))) { agentState.revision++; agentState.changedAt = performance.now(); }
      });
      agentState.observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      globalThis.__agentBrowserPageState = agentState;
    }
    // Preserve the historic diagnostic map, without resetting its counter.
    if (agentState.nodes.size > 4000) for (const [id, node] of agentState.nodes) if (!node.isConnected || node.ownerDocument !== document) agentState.nodes.delete(id);
    window.__agentBrowserDomNodeMap = agentState.nodes;
    const agentNodeId = element => {
      let id = agentState.ids.get(element);
      if (!id) {
        id = 'node:' + encodeURIComponent(agentFrameId) + ':' + agentState.documentId + ':' + agentState.next++;
        agentState.ids.set(element, id);
      }
      agentState.nodes.delete(id);
      agentState.nodes.set(id, element);
      return id;
    };
    const agentNodeById = id => {
      const node = agentState.nodes.get(id);
      if (!node || !node.isConnected || node.ownerDocument !== document) agentFail('STALE_TARGET', 'Node belongs to an expired document or is detached. Observe the selected frame again.');
      return node;
    };
    const agentVisible = element => {
      if (!element?.isConnected || element.closest?.('[inert]')) return false;
      const style = getComputedStyle(element);
      return style.display !== 'none' && !['hidden', 'collapse'].includes(style.visibility) && Number(style.opacity) !== 0 && [...element.getClientRects()].some(rect => rect.width > 0 && rect.height > 0);
    };
    const agentDialogRoot = () => {
      const elements = [...document.querySelectorAll('dialog[open],[role="dialog"],[aria-modal="true"],[popover]:popover-open,.modal,.popover,.dialog')].filter(agentVisible);
      const active = document.activeElement;
      return elements.sort((a, b) => {
        if (a.contains(b)) return 1;
        if (b.contains(a)) return -1;
        const focus = Number(b.contains(active)) - Number(a.contains(active));
        return focus || (parseInt(getComputedStyle(b).zIndex) || 0) - (parseInt(getComputedStyle(a).zIndex) || 0);
      })[0] || null;
    };
    const agentObservation = (scope = 'page') => ({ capturedAt: new Date().toISOString(), documentId: agentState.documentId, frameId: agentFrameId, revision: agentState.revision, lastMutationAgeMs: performance.now() - agentState.changedAt, scope, focusedRoot: agentDialogRoot() ? agentNodeId(agentDialogRoot()) : null });
    const agentUnique = (selector, root = document) => {
      let matches;
      try { matches = [...root.querySelectorAll(selector)]; } catch { agentFail('INVALID_SELECTOR', 'Invalid selector: ' + selector); }
      const visible = matches.filter(agentVisible);
      const candidates = visible.length ? visible : matches;
      if (candidates.length > 1) agentFail('AMBIGUOUS_TARGET', 'Selector matches ' + candidates.length + ' elements. Use a fresh nodeId or a narrower selector: ' + selector);
      if (!candidates.length) agentFail('TARGET_NOT_FOUND', 'No element matches in this frame. Check the selector or observe after the element loads: ' + selector);
      return candidates[0];
    };
  `;
}

export function pageStateExpression() {
  return `(() => { ${pageStateSource()} return { ...agentObservation(), lastMutationAgeMs: performance.now() - agentState.changedAt, readyState: document.readyState }; })()`;
}

export function nodeFrameId(nodeId: unknown): string | undefined {
  if (typeof nodeId !== "string" || !nodeId.startsWith("node:")) return undefined;
  try {
    const id = decodeURIComponent(nodeId.split(":")[1] ?? "");
    return id === "main" ? undefined : id;
  } catch {
    throw Object.assign(new Error("Malformed nodeId. Use a current nodeId from a browser observation."), {
      code: "INVALID_REQUEST", executionState: "not_started", uncertain: false, retryable: false,
    });
  }
}

type Clip = { x: number; y: number; width: number; height: number };

export function normalizeObservationClip(clip?: Clip) {
  return clip && Number.isFinite(clip.x) && Number.isFinite(clip.y) && Number.isFinite(clip.width) && Number.isFinite(clip.height)
    ? {
        x: Math.round(clip.x),
        y: Math.round(clip.y),
        width: Math.max(1, Math.round(clip.width)),
        height: Math.max(1, Math.round(clip.height)),
      }
    : null;
}

export function observationSelectorSource(depth: number, classLimit: number, includeRole: boolean) {
  return `
    const selectorFor = (element) => {
      if (element.id) return '#' + CSS.escape(element.id);
      const parts = [];
      for (let node = element; node && node.nodeType === Node.ELEMENT_NODE && node !== document.documentElement; node = node.parentElement) {
        let part = node.localName;
        if (!part) break;
        ${includeRole ? `const role = node.getAttribute('role');
        if (role && parts.length === 0) part += '[role="' + CSS.escape(role) + '"]';` : ""}
        if (node.classList.length) part += '.' + [...node.classList].slice(0, ${classLimit}).map((name) => CSS.escape(name)).join('.');
        const parent = node.parentElement;
        if (parent) {
          const siblings = [...parent.children].filter((sibling) => sibling.localName === node.localName);
          if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')';
        }
        parts.unshift(part);
        if (parts.length >= ${depth}) break;
      }
      return parts.join(' > ');
    };
  `;
}

// Visual maps skip tiny rectangles. Inspection also keeps one more level of selector ancestry.
export function observationElementsSource({ compactLimit, textLimit, minRectSize, selectorDepth }: { compactLimit: number; textLimit: number | "maxText"; minRectSize: number; selectorDepth: number }) {
  return `
    const compact = (value, max = ${compactLimit}) => String(value || '').replace(/\\s+/g, ' ').trim().slice(0, max);
    const textOf = (element, max = ${textLimit}) => compact(element.innerText || (element.matches('input[type="password"],input[type="file"],input[autocomplete="one-time-code"],input[autocomplete^="cc-"]') ? '' : element.value) || element.textContent || '', max);
    const textById = (id) => id ? compact((document.getElementById(id)?.innerText || document.getElementById(id)?.textContent || ''), 180) : '';
    const visible = (element) => {
      if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) return false;
      for (const rect of element.getClientRects()) {
        if (rect.width > ${minRectSize} && rect.height > ${minRectSize}) return true;
      }
      return false;
    };
    const boxFor = (element) => {
      const rect = element.getBoundingClientRect();
      return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
    };
    const inViewport = (element) => {
      const rect = element.getBoundingClientRect();
      return rect.bottom >= 0 && rect.right >= 0 && rect.top <= innerHeight && rect.left <= innerWidth;
    };
    ${observationSelectorSource(selectorDepth, 2, true)}
    const nameFor = (element) => {
      const labelledBy = compact(String(element.getAttribute('aria-labelledby') || '').split(/\\s+/).map(textById).filter(Boolean).join(' '), 180);
      return compact(element.getAttribute('aria-label') || labelledBy || element.getAttribute('placeholder') || element.getAttribute('alt') || element.getAttribute('title') || element.labels?.[0]?.innerText || '', 180);
    };
    const interactive = (element) => element.matches('a,button,input,textarea,select,[role="button"],[role="link"],[role="menuitem"],[role="checkbox"],[role="radio"],[role="switch"],[role="textbox"],[role="combobox"],[role="tab"],[tabindex],summary,label,[contenteditable],option');
  `;
}

export function observationUnitSource(name: "summary" | "unit", textLimit: string) {
  return `const type = element.getAttribute('type');
      const ${name} = {
        node_id: idFor(element), frameId: agentFrameId,
        kind: kindFor(element),
        text: type === 'password' ? '' : textOf(element, ${textLimit}),
        selector: selectorFor(element),
        boundingBox: boxFor(element),
        inViewport: inViewport(element),
        interactive: interactive(element),
      };
      const role = element.getAttribute('role');
      if (role) ${name}.role = role;
      const name = nameFor(element);
      if (name) ${name}.name = name;
      if (type) ${name}.type = type;
      const placeholder = element.getAttribute('placeholder');
      if (placeholder) ${name}.placeholder = placeholder;`;
}

export function searchElementKindSource() {
  return `
    const kindFor = (element) => {
      const tag = element.localName;
      const role = element.getAttribute('role');
      if (/^h[1-6]$/.test(tag)) return 'heading';
      if (tag === 'a') return 'link';
      if (tag === 'button' || role === 'button') return 'button';
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || element.isContentEditable) return 'field';
      if (tag === 'option') return 'option';
      if (tag === 'form') return 'form';
      if (tag === 'main' || tag === 'section' || tag === 'article' || tag === 'nav' || tag === 'aside' || role === 'region') return 'region';
      if (element.hasAttribute('aria-live') || role === 'status' || role === 'alert') return 'status';
      return role || 'element';
    };
  `;
}

export function observationScopeSource(options: { scope?: string; selector?: string; nodeId?: string; clip?: Clip }) {
  const scope = ["auto", "page", "viewport", "focused"].includes(options.scope ?? "") ? options.scope : "auto";
  const selector = typeof options.selector === "string" && options.selector.length > 0 ? options.selector : null;
  const nodeId = typeof options.nodeId === "string" && options.nodeId.length > 0 ? options.nodeId : null;
  return `
    const requestedScope = ${JSON.stringify(scope)};
    const requestedSelector = ${JSON.stringify(selector)};
    const requestedNodeId = ${JSON.stringify(nodeId)};
    const requestedClip = ${JSON.stringify(normalizeObservationClip(options.clip))};
    const intersectsClip = (element) => {
      if (!requestedClip) return true;
      const rect = element.getBoundingClientRect();
      const left = Math.max(rect.left, requestedClip.x);
      const top = Math.max(rect.top, requestedClip.y);
      const right = Math.min(rect.right, requestedClip.x + requestedClip.width);
      const bottom = Math.min(rect.bottom, requestedClip.y + requestedClip.height);
      return right > left && bottom > top;
    };
    const rootForScope = () => {
      if (requestedNodeId) {
        return { root: agentNodeById(requestedNodeId), mode: 'node' };
      }
      if (requestedSelector) {
        const node = agentUnique(requestedSelector);
        if (node) return { root: node, mode: 'selector' };
      }
      if (requestedScope === 'focused' || requestedScope === 'auto') {
        const root = agentDialogRoot();
        if (root) return { root, mode: 'focused' };
      }
      return { root: document, mode: requestedScope === 'viewport' ? 'viewport' : 'page' };
    };
    const observedScopeBox = (scopeInfo) => scopeInfo.root && scopeInfo.root !== document
      ? boxFor(scopeInfo.root) : { x: 0, y: 0, width: innerWidth, height: innerHeight };
    const observedScope = (scopeInfo, boundingBox) => ({
      requested: requestedScope,
      mode: scopeInfo.mode,
      ...(requestedSelector ? { selector: requestedSelector } : {}),
      ...(scopeInfo.root && scopeInfo.root !== document ? { node_id: agentNodeId(scopeInfo.root) } : {}),
      boundingBox,
      ...(requestedClip ? { clip: requestedClip } : {}),
    });
  `;
}

export function scopedCandidatesSource() {
  return `
    const scopeInfo = rootForScope();
    const queryRoot = scopeInfo.root === document ? document : scopeInfo.root;
    const rawCandidates = queryRoot === document
      ? [...document.querySelectorAll(candidateSelector)]
      : [queryRoot, ...queryRoot.querySelectorAll(candidateSelector)];
    const candidates = [...new Set(rawCandidates)]
      .filter(visible)
      .filter((element) => scopeInfo.mode !== 'viewport' || inViewport(element))
      .filter(intersectsClip)
  `;
}
