import type { ElementTarget, SelectorCandidate } from '../model/actions.js';
import type { SnapshotElement } from '../ai/types.js';
import type { Using } from './webdriver.js';

/**
 * Windows UI Automation (UIA) helpers shared by the desktop recorder, replay
 * engine and AI healer:
 *
 *  - parse the driver's page source (an XML dump of the UIA tree),
 *  - map UIA control types to ARIA-style roles, so the healing guard and the
 *    step editor treat a Win32 "Edit" like a web textbox,
 *  - rank locators for an element (AutomationId > control type + Name > Name >
 *    ClassName > XPath), the same "best first, rest are fallbacks" model the
 *    web recorder uses,
 *  - turn a SelectorCandidate into the W3C (using, value) pair the driver needs.
 */

// --------------------------------------------------------------------------- XML

export interface UiaNode {
  /** UIA control type, e.g. Button, Edit, Window (the XML tag). */
  tag: string;
  attrs: Record<string, string>;
  children: UiaNode[];
  parent?: UiaNode;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decode(s: string) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
    return ENTITIES[e] ?? m;
  });
}

/** Small, forgiving XML parser for UIA page sources (elements and attributes only). */
export function parseUiaXml(xml: string): UiaNode {
  const root: UiaNode = { tag: '#document', attrs: {}, children: [] };
  let cur = root;
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE[^>]*>|<\/\s*([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    if (m[1]) { // close tag
      let n: UiaNode | undefined = cur;
      while (n && n.tag !== m[1]) n = n.parent;
      if (n?.parent) cur = n.parent;
      continue;
    }
    if (!m[2]) continue;
    const attrs: Record<string, string> = {};
    const are = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let a: RegExpExecArray | null;
    while ((a = are.exec(m[3] ?? ''))) attrs[a[1]] = decode(a[2] ?? a[3] ?? '');
    const node: UiaNode = { tag: m[2], attrs, children: [], parent: cur };
    cur.children.push(node);
    if (!m[4]) cur = node;
  }
  return root;
}

export function* walk(n: UiaNode): Generator<UiaNode> {
  if (n.tag !== '#document') yield n;
  for (const c of n.children) yield* walk(c);
}

// --------------------------------------------------------------------------- roles

const ROLE_OF: Record<string, string> = {
  Button: 'button', SplitButton: 'button', Hyperlink: 'link', Edit: 'textbox', Document: 'textbox',
  CheckBox: 'checkbox', RadioButton: 'radio', ComboBox: 'combobox', List: 'listbox', ListItem: 'option',
  Menu: 'menu', MenuBar: 'menubar', MenuItem: 'menuitem', Tab: 'tablist', TabItem: 'tab', Tree: 'tree',
  TreeItem: 'treeitem', Slider: 'slider', Spinner: 'spinbutton', ProgressBar: 'progressbar', ScrollBar: 'scrollbar',
  Table: 'table', DataGrid: 'grid', DataItem: 'row', Header: 'rowgroup', HeaderItem: 'columnheader',
  Text: 'text', Image: 'img', ToolBar: 'toolbar', StatusBar: 'status', Group: 'group', Window: 'window',
  Pane: 'region', TitleBar: 'banner', ToolTip: 'tooltip', Calendar: 'grid', Thumb: 'button', Separator: 'separator',
};
const CONTROL_OF: Record<string, string> = Object.fromEntries(
  Object.entries(ROLE_OF).filter(([k]) => !['SplitButton', 'Document', 'Thumb', 'Calendar'].includes(k)).map(([k, v]) => [v, k]),
);

/** ARIA-style role for a UIA control type (unknown types keep their name in lower case). */
export function roleOf(controlType: string): string { return ROLE_OF[controlType] ?? controlType.toLowerCase(); }
/** UIA control type for a role value: accepts either "Button" or "button". */
export function controlTypeOf(role: string): string {
  if (/^[A-Z]/.test(role)) return role;
  return CONTROL_OF[role] ?? role.charAt(0).toUpperCase() + role.slice(1);
}

const INTERACTIVE = new Set(['Button', 'SplitButton', 'Hyperlink', 'Edit', 'Document', 'CheckBox', 'RadioButton', 'ComboBox', 'List', 'ListItem',
  'MenuItem', 'TabItem', 'TreeItem', 'Slider', 'Spinner', 'DataItem', 'HeaderItem', 'Text', 'Image', 'Window']);

// --------------------------------------------------------------------------- locators

/** XPath string literal for any text (handles both quote kinds). */
export function xq(s: string): string {
  if (!s.includes('"')) return `"${s}"`;
  if (!s.includes("'")) return `'${s}'`;
  return `concat(${s.split('"').map((p) => `"${p}"`).join(`, '"', `)})`;
}

/** Runtime-generated ids (RuntimeId-like "42.1234.5", GUIDs, long numbers) change between launches. */
export function isDynamicId(id: string): boolean {
  return /^\d+(\.\d+){2,}$/.test(id) || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id) || /^\d{6,}$/.test(id) || /^(HwndWrapper|WindowsForms\d+)/.test(id);
}

/** The W3C locator a driver needs for a selector. */
export function toW3c(sel: SelectorCandidate): { using: Using; value: string } {
  const name = sel.options?.name;
  switch (sel.strategy) {
    case 'accessibilityId': case 'testid': case 'id': return { using: 'accessibility id', value: sel.value };
    case 'name': case 'label': case 'placeholder': case 'title': case 'alt':
      return sel.options?.exact === false ? { using: 'xpath', value: `//*[contains(@Name, ${xq(sel.value)})]` } : { using: 'name', value: sel.value };
    case 'text': return sel.options?.exact ? { using: 'name', value: sel.value } : { using: 'xpath', value: `//*[contains(@Name, ${xq(sel.value)})]` };
    case 'className': return { using: 'class name', value: sel.value };
    case 'role': {
      const tag = controlTypeOf(sel.value);
      return name !== undefined ? { using: 'xpath', value: `//${tag}[@Name=${xq(name)}]` } : { using: 'tag name', value: tag };
    }
    case 'xpath': return { using: 'xpath', value: sel.value };
    default: throw new Error(`"${sel.strategy}" locators cannot find Windows desktop elements`);
  }
}

/** True when `n` matches the selector (used to rank and to check uniqueness without a driver round-trip). */
export function nodeMatches(n: UiaNode, sel: SelectorCandidate): boolean {
  const a = n.attrs;
  switch (sel.strategy) {
    case 'accessibilityId': case 'testid': case 'id': return a.AutomationId === sel.value;
    case 'name': case 'label': case 'placeholder': case 'title': case 'alt': return a.Name === sel.value;
    case 'text': return sel.options?.exact ? a.Name === sel.value : (a.Name ?? '').includes(sel.value);
    case 'className': return a.ClassName === sel.value;
    case 'role': return n.tag === controlTypeOf(sel.value) && (sel.options?.name === undefined || a.Name === sel.options.name);
    case 'xpath': return absoluteXPath(n) === sel.value;
    default: return false;
  }
}

/** /Window/Pane[2]/Edit style path from the root. */
export function absoluteXPath(n: UiaNode): string {
  const parts: string[] = [];
  for (let c: UiaNode | undefined = n; c && c.tag !== '#document'; c = c.parent) {
    const sibs = c.parent ? c.parent.children.filter((s) => s.tag === c!.tag) : [c];
    parts.unshift(sibs.length > 1 ? `${c.tag}[${sibs.indexOf(c) + 1}]` : c.tag);
  }
  return '/' + parts.join('/');
}

/** /Window/Pane[2]/Edit path from the recorder's ancestor list (window first). */
export function absolutePathXPath(path: Array<{ controlType: string; index?: number; of?: number }>): string {
  return '/' + path.map((p, i) => (i > 0 && (p.of ?? 1) > 1 ? `${p.controlType}[${p.index ?? 1}]` : p.controlType)).join('/');
}

/** What a scorer needs to know about an element, from a live tree or from the recorder. */
export interface DesktopElementInfo {
  controlType: string;
  automationId?: string;
  name?: string;
  className?: string;
  /** Absolute XPath from the window down to the element. */
  xpath?: string;
}
/** How many elements in the window share each property (1 = unique). */
export interface DesktopMatchCounts { automationId?: number; typeAndName?: number; name?: number; className?: number }

/** Ranked locators, best first (AutomationId > control type + Name > Name > ClassName > XPath). */
export function selectorsFromCounts(e: DesktopElementInfo, c: DesktopMatchCounts): SelectorCandidate[] {
  const out: SelectorCandidate[] = [];
  const add = (sel: Omit<SelectorCandidate, 'score' | 'matchCount'>, n: number | undefined, unique: number, shared: number, notes: string[] = []) => {
    if (n === 0) return;
    const matchCount = n ?? 1;
    const all = matchCount > 1 ? [...notes, `matches ${matchCount} elements`] : notes;
    out.push({ ...sel, score: matchCount === 1 ? unique : shared, matchCount, ...(all.length ? { notes: all } : {}) });
  };
  const id = e.automationId ?? '';
  const name = e.name ?? '';
  if (id) { const dyn = isDynamicId(id); add({ strategy: 'accessibilityId', value: id }, c.automationId, dyn ? 40 : 95, dyn ? 20 : 60, dyn ? ['dynamic AutomationId penalised'] : []); }
  if (name) add({ strategy: 'role', value: e.controlType, options: { name } }, c.typeAndName, 85, 45);
  if (name && name.length <= 80) add({ strategy: 'name', value: name }, c.name, 75, 35);
  if (e.className) add({ strategy: 'className', value: e.className }, c.className, 55, 15);
  if (e.xpath) out.push({ strategy: 'xpath', value: e.xpath, score: 30, matchCount: 1, notes: ['positional path: breaks when the layout changes'] });
  return out.sort((a, b) => b.score - a.score);
}

/** Ranked locators for a node of a parsed tree; uniqueness is checked against the whole tree. */
export function rankDesktopSelectors(n: UiaNode, root: UiaNode): SelectorCandidate[] {
  const all = [...walk(root)];
  const a = n.attrs;
  const count = (f: (x: UiaNode) => boolean) => all.filter(f).length;
  return selectorsFromCounts(
    { controlType: n.tag, automationId: a.AutomationId, name: a.Name, className: a.ClassName, xpath: absoluteXPath(n) },
    {
      automationId: a.AutomationId ? count((x) => x.attrs.AutomationId === a.AutomationId) : undefined,
      typeAndName: a.Name ? count((x) => x.tag === n.tag && x.attrs.Name === a.Name) : undefined,
      name: a.Name ? count((x) => x.attrs.Name === a.Name) : undefined,
      className: a.ClassName ? count((x) => x.attrs.ClassName === a.ClassName) : undefined,
    },
  );
}

/** The recorded element description (ElementTarget) for a UIA node. */
export function targetFromNode(n: UiaNode, root: UiaNode): ElementTarget {
  const a = n.attrs;
  const attributes: Record<string, string> = {};
  for (const k of ['AutomationId', 'ClassName', 'FrameworkId', 'HelpText', 'LocalizedControlType']) if (a[k]) attributes[k] = a[k];
  const box = ['x', 'y', 'width', 'height'].map((k) => Number(a[k]));
  return {
    tagName: n.tag,
    role: roleOf(n.tag),
    accessibleName: a.Name || undefined,
    attributes,
    selectors: rankDesktopSelectors(n, root),
    ...(box.every(Number.isFinite) && box[2] > 0 ? { boundingBox: { x: box[0], y: box[1], width: box[2], height: box[3] } } : {}),
  };
}

// --------------------------------------------------------------------------- AI snapshot

/**
 * Candidate elements for AI healing, in the same shape the web healer sends,
 * so the prompt, schema and prompt-injection guard are shared.
 */
export function snapshotUia(root: UiaNode, max = 250): { elements: SnapshotElement[]; nodes: Map<number, UiaNode> } {
  const elements: SnapshotElement[] = [];
  const nodes = new Map<number, UiaNode>();
  for (const n of walk(root)) {
    if (elements.length >= max) break;
    const a = n.attrs;
    if (!INTERACTIVE.has(n.tag) && !a.AutomationId && !a.Name) continue;
    if (a.IsEnabled === 'False' && n.tag === 'Text') continue;
    const index = elements.length;
    const attributes: Record<string, string> = {};
    if (a.AutomationId) attributes.automationId = a.AutomationId;
    if (a.ClassName) attributes.className = a.ClassName;
    if (a.IsEnabled === 'False') attributes.disabled = 'true';
    if (n.tag === 'Edit' || n.tag === 'Document') attributes.type = 'text';
    const ctx: string[] = [];
    for (let p = n.parent; p && p.tag !== '#document' && ctx.length < 3; p = p.parent) if (p.attrs.Name) ctx.unshift(`${p.tag} '${p.attrs.Name.slice(0, 30)}'`);
    elements.push({
      index, tag: n.tag, role: roleOf(n.tag), name: a.Name || undefined, text: a['Value.Value'] || undefined, attributes,
      context: ctx.join(' > ') || undefined, visible: a.IsOffscreen !== 'True',
    });
    nodes.set(index, n);
  }
  return { elements, nodes };
}
