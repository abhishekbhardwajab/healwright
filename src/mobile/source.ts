import type { ElementTarget, SelectorCandidate, TestPlatform } from '../model/actions.js';

/**
 * Native UI hierarchy (Appium page source) → element tree, element under a
 * point, and ranked locators.
 *
 * Android (UiAutomator2): nodes carry resource-id, text, content-desc, class,
 * clickable and bounds="[x1,y1][x2,y2]" (physical pixels).
 * iOS (XCUITest): XCUIElementType* nodes carry name, label, value, type and
 * x/y/width/height (points).
 */

export interface NativeNode {
  tag: string;
  attrs: Record<string, string>;
  children: NativeNode[];
  parent?: NativeNode;
  bounds?: { x: number; y: number; width: number; height: number };
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
  if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
  return ENTITIES[e] ?? m;
});

/** Small XML parser for page sources: elements and attributes only (text nodes, comments and PIs are skipped). */
export function parseSource(xml: string): NativeNode {
  const root: NativeNode = { tag: '#root', attrs: {}, children: [] };
  const stack: NativeNode[] = [root];
  const tagRe = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE[^>]*>/g;
  const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  let count = 0;
  while ((m = tagRe.exec(xml))) {
    if (!m[2]) continue;
    const [, closing, tag, attrText, selfClosing] = m;
    if (closing) {
      while (stack.length > 1) { const top = stack.pop()!; if (top.tag === tag) break; }
      continue;
    }
    if (++count > 50_000) throw new Error('Page source is too large');
    const attrs: Record<string, string> = {};
    let a: RegExpExecArray | null;
    attrRe.lastIndex = 0;
    while ((a = attrRe.exec(attrText ?? ''))) attrs[a[1]] = decode(a[2] ?? a[3] ?? '');
    const parent = stack[stack.length - 1];
    const node: NativeNode = { tag, attrs, children: [], parent };
    node.bounds = boundsOf(attrs);
    parent.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}

function boundsOf(a: Record<string, string>): NativeNode['bounds'] {
  const b = a.bounds?.match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
  if (b) { const [x1, y1, x2, y2] = b.slice(1).map(Number); return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 }; }
  if (a.x !== undefined && a.width !== undefined) return { x: Number(a.x), y: Number(a.y), width: Number(a.width), height: Number(a.height) };
  return undefined;
}

export function* walk(n: NativeNode): Generator<NativeNode> {
  for (const c of n.children) { yield c; yield* walk(c); }
}

export function platformOf(root: NativeNode): 'android' | 'ios' {
  for (const n of walk(root)) {
    if (n.tag.startsWith('XCUIElementType')) return 'ios';
    if (n.attrs['resource-id'] !== undefined || n.attrs.package !== undefined) return 'android';
  }
  return 'android';
}

const visible = (n: NativeNode) => n.attrs.displayed !== 'false' && n.attrs.visible !== 'false' && !!n.bounds && n.bounds.width > 0 && n.bounds.height > 0;
const contains = (n: NativeNode, x: number, y: number) => !!n.bounds && x >= n.bounds.x && y >= n.bounds.y && x < n.bounds.x + n.bounds.width && y < n.bounds.y + n.bounds.height;
const interactive = (n: NativeNode) => n.attrs.clickable === 'true' || n.attrs['long-clickable'] === 'true' || n.attrs.checkable === 'true' || n.attrs.focusable === 'true' && /EditText|Button|Switch|CheckBox/.test(n.attrs.class ?? '')
  || /XCUIElementType(Button|TextField|SecureTextField|Switch|Cell|Link|SearchField|TextView|Slider|SegmentedControl)$/.test(n.tag);

/**
 * The element a tap at (x, y) lands on: the smallest visible element under the
 * point, lifted to its nearest interactive ancestor when the hit is a plain
 * label inside a button or list cell (that is what receives the tap).
 */
export function elementAt(root: NativeNode, x: number, y: number): NativeNode | undefined {
  let best: NativeNode | undefined;
  for (const n of walk(root)) {
    if (!visible(n) || !contains(n, x, y)) continue;
    if (!best || area(n) <= area(best)) best = n;
  }
  if (!best || interactive(best)) return best;
  for (let p = best.parent; p && p.tag !== '#root'; p = p.parent) {
    if (interactive(p) && contains(p, x, y)) {
      // The tappable ancestor is the better target when it can be located on its own. Otherwise
      // keep the label: tapping its centre lands on the ancestor anyway, and its text locates it.
      return hasOwnLocator(p) || !hasOwnLocator(best) && !best.attrs.text && !best.attrs.label ? p : best;
    }
  }
  return best;
}
const area = (n: NativeNode) => (n.bounds ? n.bounds.width * n.bounds.height : Infinity);
const hasOwnLocator = (n: NativeNode) => !!(n.attrs['content-desc'] || n.attrs['resource-id'] || (n.tag.startsWith('XCUI') && n.attrs.name));

const xq = (s: string) => (s.includes("'") ? `concat('${s.split("'").join(`', "'", '`)}')` : `'${s}'`);

/** Accessibility id, resource id, text and class of a node, per platform. */
export function nodeInfo(n: NativeNode, platform: 'android' | 'ios') {
  if (platform === 'android') {
    return { accessibilityId: n.attrs['content-desc'] || undefined, id: n.attrs['resource-id'] || undefined, text: n.attrs.text || undefined, className: n.attrs.class || n.tag, enabled: n.attrs.enabled !== 'false', checked: n.attrs.checked === 'true' };
  }
  return { accessibilityId: n.attrs.name || undefined, id: undefined, text: n.attrs.label || n.attrs.value || undefined, className: n.tag, enabled: n.attrs.enabled !== 'false', checked: n.attrs.value === '1' && /Switch|CheckBox/.test(n.tag) };
}

function countMatches(root: NativeNode, pred: (n: NativeNode) => boolean) { let k = 0; for (const n of walk(root)) if (pred(n)) k++; return k; }

/** Absolute index path xpath, the last resort. */
function indexXpath(n: NativeNode): string {
  const parts: string[] = [];
  for (let c: NativeNode | undefined = n; c && c.tag !== '#root'; c = c.parent) {
    const sibs = c.parent?.children.filter((s) => s.tag === c!.tag) ?? [c];
    parts.unshift(sibs.length > 1 ? `${c.tag}[${sibs.indexOf(c) + 1}]` : c.tag);
  }
  return '/' + parts.join('/');
}

/**
 * Ranked locators for a native element, each checked for uniqueness against
 * the same page source (matchCount). Order: accessibility id, resource id,
 * text, class + text, index path.
 */
export function describeNode(root: NativeNode, n: NativeNode, platform: 'android' | 'ios' = platformOf(root)): ElementTarget {
  const info = nodeInfo(n, platform);
  const cands: SelectorCandidate[] = [];
  const add = (strategy: SelectorCandidate['strategy'], value: string, score: number, pred: (x: NativeNode) => boolean, notes?: string[]) => {
    const matchCount = countMatches(root, pred);
    cands.push({ strategy, value, score: matchCount === 1 ? score : Math.max(5, score - 40), matchCount, ...(notes ? { notes } : {}) });
  };
  if (info.accessibilityId) add('accessibilityId', info.accessibilityId, 95, (x) => nodeInfo(x, platform).accessibilityId === info.accessibilityId);
  if (info.id) {
    const generated = /:id\/(\d+|[a-f0-9]{8,})$/.test(info.id);
    add('id', info.id, generated ? 50 : 90, (x) => x.attrs['resource-id'] === info.id, generated ? ['looks generated'] : undefined);
  }
  // A text field's text is what the user typed: it changes, so it is no locator.
  const editable = /EditText|XCUIElementType(TextField|SecureTextField|SearchField|TextView)$/.test(info.className);
  if (info.text && !editable) {
    const attr = platform === 'android' ? '@text' : (n.attrs.label ? '@label' : '@value');
    add('xpath', `//*[${attr}=${xq(info.text)}]`, 75, (x) => nodeInfo(x, platform).text === info.text && (platform === 'android' ? x.attrs.text === info.text : (n.attrs.label ? x.attrs.label : x.attrs.value) === info.text));
    const scoped = platform === 'android' ? `//*[@class=${xq(info.className)} and @text=${xq(info.text)}]` : `//${info.className}[${attr}=${xq(info.text)}]`;
    add('xpath', scoped, 70, (x) => nodeInfo(x, platform).className === info.className && nodeInfo(x, platform).text === info.text);
  }
  cands.push({ strategy: 'xpath', value: indexXpath(n), score: 10, matchCount: 1, notes: ['position in the screen hierarchy; breaks when the layout changes'] });
  // Unique first, then by score; keep the first three distinct values.
  const seen = new Set<string>();
  const selectors = cands.sort((a, b) => Number(b.matchCount === 1) - Number(a.matchCount === 1) || b.score - a.score)
    .filter((c) => { const k = c.strategy + c.value; if (seen.has(k)) return false; seen.add(k); return true; });
  return {
    tagName: info.className.split('.').pop() ?? info.className,
    role: platform === 'ios' ? n.tag.replace('XCUIElementType', '').toLowerCase() : (info.className.split('.').pop() ?? '').toLowerCase(),
    accessibleName: info.accessibilityId ?? info.text,
    text: info.text,
    attributes: Object.fromEntries(Object.entries({ 'resource-id': info.id, 'content-desc': platform === 'android' ? info.accessibilityId : undefined, name: platform === 'ios' ? info.accessibilityId : undefined, class: info.className }).filter(([, v]) => v)) as Record<string, string>,
    selectors,
    ...(n.bounds ? { boundingBox: n.bounds } : {}),
  };
}

/**
 * W3C "using"/"value" for a native locator. Web strategies with an obvious
 * native meaning are mapped too (testid → accessibility id, text → xpath).
 */
export function toW3C(sel: SelectorCandidate, platform: TestPlatform): { using: string; value: string } {
  const textAttr = platform === 'ios' ? '@label' : '@text';
  switch (sel.strategy) {
    case 'accessibilityId': case 'testid': return { using: 'accessibility id', value: sel.value };
    case 'id': return { using: 'id', value: sel.value };
    case 'name': return { using: 'name', value: sel.value };
    case 'className': return { using: 'class name', value: sel.value };
    case 'xpath': return { using: 'xpath', value: sel.value };
    case 'androidUiautomator': return { using: '-android uiautomator', value: sel.value };
    case 'iosPredicate': return { using: '-ios predicate string', value: sel.value };
    case 'text': return { using: 'xpath', value: sel.options?.exact === false ? `//*[contains(${textAttr}, ${xq(sel.value)})]` : `//*[${textAttr}=${xq(sel.value)}]` };
    case 'label': case 'title': case 'alt': case 'placeholder': return { using: 'accessibility id', value: sel.value };
    default: throw new Error(`"${sel.strategy}" locators do not work in native apps; use an accessibility id, resource id or xpath`);
  }
}

export function nativeSelectorLabel(sel: SelectorCandidate): string {
  return `${sel.strategy}=${sel.value}`;
}
