import { normalizeObservationClip,observationElementsSource,observationScopeSource,scopedCandidatesSource,searchElementKindSource,pageStateSource } from "./page-state.ts";
export type InspectionOptions = { maxResults?: number; scope?: string; selector?: string; nodeId?: string; query?: string; detail?: string; clip?: { x: number; y: number; width: number; height: number }; tabId?: number; depth?: number; maxChildren?: number; maxText?: number };
export function visualMapExpression(options: InspectionOptions = {}) {
  const maxResults = options.maxResults !== undefined && Number.isInteger(options.maxResults) && options.maxResults > 0 ? Math.min(options.maxResults, 250) : 80;
  const scope = ["auto", "page", "viewport", "focused"].includes(options.scope ?? "") ? options.scope : "auto";
  const rootSelector = typeof options.selector === "string" && options.selector.length > 0 ? options.selector : null;
  const containerNodeId = typeof options.nodeId === "string" && options.nodeId.length > 0 ? options.nodeId : null;
  const query = typeof options.query === "string" && options.query.length > 0 ? options.query : "";
  const detail = options.detail === "debug" ? "debug" : "lean";
  const clip = normalizeObservationClip(options.clip);
  return `(() => {
    ${pageStateSource()}
    const maxResults = ${JSON.stringify(maxResults)};
    const requestedScope = ${JSON.stringify(scope)};
    const requestedSelector = ${JSON.stringify(rootSelector)};
    const requestedNodeId = ${JSON.stringify(containerNodeId)};
    const requestedQuery = ${JSON.stringify(query)};
    const requestedDetail = ${JSON.stringify(detail)};
    const requestedClip = ${JSON.stringify(clip)};
    ${observationElementsSource({ compactLimit: 240, textLimit: 240, minRectSize: 1, selectorDepth: 4 })}
    ${observationScopeSource()}
    const kindFor = (element) => {
      const tag = element.localName;
      const role = element.getAttribute('role');
      const type = String(element.getAttribute('type') || '').toLowerCase();
      if (tag === 'button' || role === 'button') return 'button';
      if (tag === 'a' || role === 'link') return 'link';
      if (tag === 'input' && (type === 'checkbox' || role === 'checkbox')) return 'checkbox';
      if (tag === 'input' && (type === 'radio' || role === 'radio')) return 'radio';
      if (role === 'switch') return 'switch';
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || role === 'textbox' || element.isContentEditable) return 'field';
      if (role === 'menuitem') return 'menuitem';
      if (role === 'tab') return 'tab';
      if (tag === 'dialog' || role === 'dialog') return 'dialog';
      if (tag === 'form' || role === 'form') return 'form';
      if (tag === 'label') return 'label';
      if (tag === 'summary') return 'summary';
      if (tag === 'svg') return 'icon';
      if (/^h[1-6]$/.test(tag)) return 'heading';
      return role || tag || 'element';
    };
    const idFor = agentNodeId;
    const lexicalScore = (value) => {
      const query = compact(requestedQuery, 240).toLowerCase();
      if (!query) return 0;
      const text = compact(value, 500).toLowerCase();
      const tokens = [...new Set(query.match(/[a-z0-9]{2,}/g) || [])];
      if (!tokens.length) return text.includes(query) ? 1 : 0;
      const matches = tokens.filter((token) => text.includes(token)).length;
      return (text.includes(query) ? 0.45 : 0) + matches / tokens.length * 0.55;
    };
    const coveredAtCenter = (element) => {
      const rect = element.getBoundingClientRect();
      const x = Math.max(0, Math.min(innerWidth - 1, Math.floor(rect.left + rect.width / 2)));
      const y = Math.max(0, Math.min(innerHeight - 1, Math.floor(rect.top + rect.height / 2)));
      const hit = document.elementFromPoint(x, y);
      return Boolean(hit && hit !== element && !element.contains(hit));
    };
    const candidateSelector = 'a,button,input,textarea,select,[role],[tabindex],summary,label,[contenteditable],details,option,svg,[aria-label],[title],dialog,form,h1,h2,h3,h4,h5,h6';
    ${scopedCandidatesSource()}
      .filter((element) => interactive(element) || nameFor(element) || textOf(element, 80))
      .map((element) => {
        const label = nameFor(element) || textOf(element, 160) || kindFor(element);
        const searchText = [kindFor(element), element.getAttribute('role'), label, textOf(element, 220), selectorFor(element)].filter(Boolean).join(' ');
        const score = lexicalScore(searchText);
        return { element, label, score, interactive: interactive(element) };
      })
      .sort((first, second) => {
        if (requestedQuery && second.score !== first.score) return second.score - first.score;
        if (second.interactive !== first.interactive) return Number(second.interactive) - Number(first.interactive);
        return first.element.compareDocumentPosition(second.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
      });
    const elements = candidates.slice(0, maxResults).map((item) => {
      const element = item.element;
      const base = {
        node_id: idFor(element), frameId: agentFrameId,
        kind: kindFor(element),
        label: item.label || null,
        box: boxFor(element),
        source: 'dom',
      };
      if (requestedDetail !== 'debug') return base;
      return {
        ...base,
        tagName: element.localName,
        role: element.getAttribute('role'),
        selector: selectorFor(element),
        text: textOf(element, 240) || null,
        interactive: item.interactive,
        disabled: Boolean(element.disabled) || element.getAttribute('aria-disabled') === 'true',
        covered: coveredAtCenter(element),
        score: Number(item.score.toFixed(4)),
      };
    });
    const scopeBox = scopeInfo.root && scopeInfo.root !== document ? boxFor(scopeInfo.root) : { x: 0, y: 0, width: innerWidth, height: innerHeight };
    return {
observation: agentObservation(typeof scopeInfo === 'undefined' ? 'page' : scopeInfo.mode), url: location.href,
      title: document.title,
      query: requestedQuery || null,
      scope: {
        requested: requestedScope,
        mode: scopeInfo.mode,
        ...(requestedSelector ? { selector: requestedSelector } : {}),
        ...(scopeInfo.root && scopeInfo.root !== document ? { node_id: idFor(scopeInfo.root) } : {}),
        boundingBox: scopeBox,
        ...(requestedClip ? { clip: requestedClip } : {}),
      },
      totalCandidates: candidates.length,
      returned: elements.length,
      truncated: candidates.length > elements.length,
      elements,
    };
  })()`;
}

export function pageInspectExpression(options: InspectionOptions = {}) {
  const nodeId = typeof options.nodeId === "string" && options.nodeId.length > 0 ? options.nodeId : null;
  const selector = typeof options.selector === "string" && options.selector.length > 0 ? options.selector : null;
  const detail = options.detail === "debug" || options.detail === "full" ? "debug" : "lean";
  const depth = options.depth !== undefined && Number.isInteger(options.depth) && options.depth >= 0 ? Math.min(options.depth, 4) : 2;
  const maxChildren = options.maxChildren !== undefined && Number.isInteger(options.maxChildren) && options.maxChildren > 0 ? Math.min(options.maxChildren, 80) : 30;
  const maxText = options.maxText !== undefined && Number.isInteger(options.maxText) && options.maxText > 0 ? Math.min(options.maxText, 2000) : 700;
  return `(() => {
    ${pageStateSource()}
    const requestedNodeId = ${JSON.stringify(nodeId)};
    const requestedSelector = ${JSON.stringify(selector)};
    const requestedDetail = ${JSON.stringify(detail)};
    const maxDepth = ${JSON.stringify(depth)};
    const maxChildren = ${JSON.stringify(maxChildren)};
    const maxText = ${JSON.stringify(maxText)};
    ${observationElementsSource({ compactLimit: 500, textLimit: "maxText", minRectSize: 0, selectorDepth: 5 })}
    ${searchElementKindSource()}
    const idFor = agentNodeId;
    const styleFor = (element) => {
      const style = getComputedStyle(element);
      return {
        display: style.display,
        position: style.position,
        color: style.color,
        backgroundColor: style.backgroundColor,
        font: compact([style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].filter(Boolean).join(' '), 160),
        border: compact(style.border, 160),
        borderRadius: style.borderRadius,
        padding: style.padding,
        margin: style.margin,
        cursor: style.cursor,
        opacity: style.opacity,
zIndex: style.zIndex,
      };
    };
    const summaryFor = (element, textMax = 220) => {
      const type = element.getAttribute('type');
      const summary = {
        node_id: idFor(element), frameId: agentFrameId,
        kind: kindFor(element),
        text: type === 'password' ? '' : textOf(element, textMax),
        selector: selectorFor(element),
        boundingBox: boxFor(element),
        inViewport: inViewport(element),
        interactive: interactive(element),
      };
      const role = element.getAttribute('role');
      if (role) summary.role = role;
      const name = nameFor(element);
      if (name) summary.name = name;
      if (type) summary.type = type;
      const placeholder = element.getAttribute('placeholder');
      if (placeholder) summary.placeholder = placeholder;
      if (Boolean(element.disabled) || element.getAttribute('aria-disabled') === 'true') summary.disabled = true;
      return summary;
    };
    const childTree = (element, level = 0) => {
      if (level >= maxDepth) return [];
      return [...element.children]
        .filter(visible)
        .slice(0, maxChildren)
        .map((child) => ({
          ...summaryFor(child, 180),
          children: childTree(child, level + 1),
        }));
    };
    const target = requestedNodeId
      ? agentNodeById(requestedNodeId)
      : requestedSelector
        ? agentUnique(requestedSelector)
        : (agentDialogRoot() || document.body);
if (!target) throw new Error(requestedNodeId ? 'DOM node ID not found in current page map: ' + requestedNodeId : 'Selector not found: ' + requestedSelector);
    const contextRoot = target.closest('main,section,article,form,dialog,nav,aside,[role="main"],[role="region"],[role="dialog"],[role="form"]') || target.parentElement || target;
    const ancestors = [];
    for (let node = target.parentElement; node && node.nodeType === Node.ELEMENT_NODE && node !== document.documentElement; node = node.parentElement) {
      ancestors.unshift(summaryFor(node, 80));
      if (ancestors.length >= 5) break;
    }
    const siblings = target.parentElement
      ? [...target.parentElement.children].filter((child) => child !== target && visible(child)).slice(0, 12).map((child) => summaryFor(child, 180))
      : [];
    const nearbyInteractives = [...contextRoot.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],[tabindex],summary,label,[contenteditable]')]
      .filter((element) => element !== target && visible(element))
      .slice(0, 20)
      .map((element) => summaryFor(element, 180));
    return {
      observation: agentObservation(typeof scopeInfo === 'undefined' ? 'page' : scopeInfo.mode),
      url: location.href,
      title: document.title,
      requested: { nodeId: requestedNodeId, selector: requestedSelector },
      target: requestedDetail === 'debug'
        ? { ...summaryFor(target, maxText), styles: styleFor(target), html: compact(target.outerHTML, 1600) }
        : summaryFor(target, maxText),
      contextRoot: summaryFor(contextRoot, 160),
      ancestors,
      siblings,
      nearbyInteractives,
      children: childTree(target),
    };
  })()`;
}
