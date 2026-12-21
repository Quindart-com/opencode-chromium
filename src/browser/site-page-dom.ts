// This helper is serialized into the fixed page interpreter. Keep it self-contained.
export function sitePageDom() {
  const hidden = '[hidden], [aria-hidden="true"], script, style, template';
  const fields = 'input, textarea, select, [contenteditable]';
  const visible = (node: Element): node is HTMLElement => node instanceof HTMLElement && !node.closest(hidden) &&
    node.getClientRects().length > 0 && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
  const pick = (root: HTMLElement | Document, selector: string) => selector === ":self"
    ? (root instanceof HTMLElement && visible(root) ? [root] : [])
    : Array.from(root.querySelectorAll(selector)).filter(visible);
  const unique = (nodes: HTMLElement[]) => nodes.length === 1 ? nodes[0] : undefined;
  function editable(node: Element | undefined): node is HTMLElement {
    if (!(node instanceof HTMLElement) || node.closest('[inert], [aria-disabled="true"], [aria-readonly="true"]') ||
        /password|passcode|one-time-code|secret|credential|api.?key|access.?token|security.?code|(?:^|[\s_-])(?:otp|pin|cc|cvv)(?:$|[\s_-])/i.test(
          ['name', 'id', 'autocomplete', 'aria-label'].map(attr => node.getAttribute(attr) ?? '').join(' '))) return false;
    if (node instanceof HTMLInputElement) return !node.disabled && !node.readOnly && ['text', 'search'].includes(node.type);
    if (node instanceof HTMLTextAreaElement) return !node.disabled && !node.readOnly;
    return node.isContentEditable && node.matches('[contenteditable]');
  }
  function editorText(node: HTMLElement) {
    return (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) ? node.value : node.innerText;
  }
  function cellText(cell?: HTMLElement) {
    if (!cell || cell.closest(fields)) return '';
    if (!cell.querySelector(fields + ', ' + hidden) && cell.innerText?.trim()) return cell.innerText.trim();
    // Background renderers can give an empty innerText for laid-out cells.
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    let value = '';
    while (walker.nextNode()) {
      const parent = walker.currentNode.parentElement;
      if (parent && !parent.closest(fields) && visible(parent)) value += walker.currentNode.textContent;
      if (value.length > 16384) break;
    }
    return value.trim();
  }
  function rowNodes(root: HTMLElement | Document, selector: string) {
    const matches = root.querySelectorAll(selector);
    const limit = Math.min(matches.length, 5000);
    const rows: HTMLElement[] = [];
    for (let i = 0; i < limit; i++) {
      const row = matches[i]!;
      if (visible(row) && !row.matches('tr:has(> th):not(:has(> td)), [role=row]:has(> [role=columnheader]):not(:has(> [role=cell], > [role=gridcell]))') &&
          !(row.matches('tr,[role=row]') && row.closest('thead'))) rows.push(row);
    }
    return { rows, clipped: matches.length > limit, total: matches.length };
  }
  function owned(row: HTMLElement, selector: string, boundaries?: string) {
    return pick(row, selector).filter(node => !boundaries || !node.closest(boundaries) || node.closest(boundaries) === row ||
      !row.contains(node.closest(boundaries)));
  }
  function columnValue(row: HTMLElement, column: { select: string; editor?: string }, allowEditor = true, boundaries?: string) {
    const cells = owned(row, column.select, boundaries);
    const text = cellText(unique(cells));
    if (text || !allowEditor || !column.editor || cells.length > 1) return { text, matches: cells.length };
    const editors = owned(row, column.editor, boundaries);
    const editor = unique(editors);
    return { text: editable(editor) ? editorText(editor) : '', matches: editors.length };
  }
  return { visible, normalize, pick, unique, editable, editorText, rowNodes, columnValue, owned };
}
