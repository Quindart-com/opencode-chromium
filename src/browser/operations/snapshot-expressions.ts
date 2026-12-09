import { observationElementsSource,observationScopeSource,observationSelectorSource,scopedCandidatesSource,searchElementKindSource,pageStateSource } from "./page-state.ts";
export function domSnapshotExpression() {
  return `(() => {
    ${pageStateSource()}
    ${observationSelectorSource(5, 3, false)}
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0 && rect.bottom >= 0 && rect.right >= 0 && rect.top <= innerHeight && rect.left <= innerWidth;
    };
    const nameFor = (element) => element.getAttribute('aria-label') || element.getAttribute('aria-labelledby') || element.getAttribute('placeholder') || element.getAttribute('alt') || element.getAttribute('title') || element.labels?.[0]?.innerText || '';
    const snapshotRoot = agentDialogRoot() || document;
    const nodes = [...snapshotRoot.querySelectorAll('a,button,input,textarea,select,[role],[tabindex],summary,label,[contenteditable],details,option')]
      .filter(visible)
      .slice(0, 500)
      .map((element) => {
        const id = agentNodeId(element);
        const rect = element.getBoundingClientRect();
        const sensitive = element.matches('input[type="password"],input[type="file"],input[autocomplete="one-time-code"],input[autocomplete^="cc-"]');
        const text = (element.innerText || (sensitive ? '' : element.value) || element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 240);
        return {
          node_id: id, frameId: agentFrameId,
          tagName: element.localName,
          role: element.getAttribute('role'),
          ariaName: nameFor(element) || null,
          text,
          type: element.getAttribute('type'),
          selector: selectorFor(element),
          boundingBox: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
          disabled: Boolean(element.disabled) || element.getAttribute('aria-disabled') === 'true',
        };
      });
    return { observation: agentObservation(snapshotRoot === document ? 'page' : 'focused'), url: location.href, title: document.title, viewport: { width: innerWidth, height: innerHeight }, nodes };
  })()`;
}

export interface PageSearchOptions {
  maxUnits?: number;
  scope?: "auto" | "page" | "viewport" | "focused";
  selector?: string;
  containerNodeId?: string;
  clip?: { x: number; y: number; width: number; height: number };
}
export function pageSearchUnitsExpression(options: PageSearchOptions = {}) {
  const maxUnits = options.maxUnits !== undefined && Number.isInteger(options.maxUnits) && options.maxUnits > 0 ? Math.min(options.maxUnits, 1500) : 700;
  return `(() => {
    ${pageStateSource()}
    const maxUnits = ${JSON.stringify(maxUnits)};
    ${observationElementsSource({ compactLimit: 500, textLimit: 500, minRectSize: 0, selectorDepth: 4 })}
    ${searchElementKindSource()}
    ${observationScopeSource({ ...options, nodeId: options.containerNodeId })}
    const headings = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')]
      .filter(visible)
      .map((element) => ({ element, level: Number(element.localName.slice(1)), text: textOf(element, 120) }))
      .filter((heading) => heading.text);
    const headingPathFor = (element) => {
      const stack = [];
      for (const heading of headings) {
        if (!(heading.element.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
        stack[heading.level - 1] = heading.text;
        stack.length = heading.level;
      }
      return stack.filter(Boolean).slice(-4);
    };
    const landmarkFor = (element) => {
      const landmark = element.closest('main,nav,aside,header,footer,form,dialog,[role="main"],[role="navigation"],[role="complementary"],[role="banner"],[role="contentinfo"],[role="form"],[role="dialog"]');
      if (!landmark) return null;
      return compact(nameFor(landmark) || landmark.getAttribute('role') || landmark.localName, 120) || null;
    };
    const idFor = agentNodeId;
    const candidateSelector = 'a,button,input,textarea,select,[role],[tabindex],summary,label,[contenteditable],details,option,h1,h2,h3,h4,h5,h6,main,section,article,nav,aside,form,dialog,[aria-live]';
    const priority = (element) => {
      const kind = kindFor(element);
      if (kind === 'form' || kind === 'region') return 4;
      if (kind === 'heading' || kind === 'status') return 3;
      if (interactive(element)) return 2;
      return 1;
    };
    ${scopedCandidatesSource()}
      .filter((element) => interactive(element) || textOf(element, 240).length > 0)
      .sort((first, second) => {
        const byPriority = priority(second) - priority(first);
        if (byPriority) return byPriority;
return first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
      });
    const units = candidates.slice(0, maxUnits).map((element) => {
      const rect = element.getBoundingClientRect();
      const type = element.getAttribute('type');
      const unit = {
        node_id: idFor(element), frameId: agentFrameId,
        kind: kindFor(element),
        text: type === 'password' ? '' : textOf(element, interactive(element) ? 240 : 500),
        selector: selectorFor(element),
        boundingBox: boxFor(element),
        inViewport: inViewport(element),
        interactive: interactive(element),
      };
      const role = element.getAttribute('role');
      if (role) unit.role = role;
      const name = nameFor(element);
      if (name) unit.name = name;
      if (type) unit.type = type;
      const placeholder = element.getAttribute('placeholder');
      if (placeholder) unit.placeholder = placeholder;
      const headingPath = headingPathFor(element);
      if (Array.isArray(headingPath) && headingPath.length > 0) unit.headingPath = headingPath;
      const landmark = landmarkFor(element);
      if (landmark) unit.landmark = landmark;
      if (Boolean(element.disabled) || element.getAttribute('aria-disabled') === 'true') unit.disabled = true;
      return unit;
    });
    const scopeBox = observedScopeBox(scopeInfo);
    let stateHash = 2166136261;
    for (const character of (document.body?.innerText ?? '').slice(0, 32000)) stateHash = Math.imul(stateHash ^ character.charCodeAt(0), 16777619);
    return {
      observation: agentObservation(typeof scopeInfo === 'undefined' ? 'page' : scopeInfo.mode),
      url: location.href,
      title: document.title,
      decisionState: JSON.stringify([performance.timeOrigin, location.href, innerWidth, innerHeight, scrollX, scrollY, stateHash]),
      scope: observedScope(scopeInfo, scopeBox),
      totalCandidates: candidates.length,
      truncated: candidates.length > units.length,
      units,
    };
  })()`;
}
