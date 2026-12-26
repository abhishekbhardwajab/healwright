import type { ElementTarget, SelectorCandidate } from '../../model/actions.js';

/** Names and sentences: from recorded elements and URLs to words people use. */

const NOUN: Record<string, string> = {
  button: 'button', link: 'link', textbox: 'field', searchbox: 'field', combobox: 'dropdown', listbox: 'list', checkbox: 'checkbox', radio: 'option', switch: 'switch', tab: 'tab', heading: 'heading',
  img: 'image', image: 'image', menuitem: 'menu item', option: 'option', slider: 'slider', spinbutton: 'field', dialog: 'dialog', alert: 'message', status: 'message', region: 'area', navigation: 'menu',
  listitem: 'list item', row: 'row', cell: 'cell', columnheader: 'column header', table: 'table', form: 'form',
  a: 'link', input: 'field', textarea: 'field', select: 'dropdown', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading', iframe: 'frame', li: 'list item', td: 'cell', th: 'column header', label: 'label', section: 'area', ul: 'list', ol: 'list', canvas: 'canvas', p: 'text', span: 'text',
};
/** Native classes: android.widget.EditText, XCUIElementTypeButton. */
const NATIVE_NOUN: Array<[RegExp, string]> = [
  [/EditText|TextField|ElementTypeTextView/i, 'field'], [/ImageButton|Button$/i, 'button'], [/CheckBox/i, 'checkbox'], [/Switch|Toggle/i, 'switch'], [/RadioButton/i, 'option'],
  [/Image/i, 'image'], [/ScrollView|RecyclerView|ListView|Table|Collection/i, 'list'], [/TextView|StaticText/i, 'text'], [/Cell/i, 'cell'],
];

/** Text whose own content is its only name: "Order 42 placed" is a poor name for the order message. */
const CONTENT_ONLY = new Set(['p', 'span', 'div', 'li', 'td', 'output', 'strong', 'em', 'b', 'section', 'article', 'pre']);
const CONTENT_ROLES = new Set(['alert', 'status', 'paragraph', 'generic', 'log', 'cell', 'listitem']);

const clean = (s: unknown, max = 48) => {
  const v = String(s ?? '').normalize('NFC').replace(/\$\{[^}]*\}?/g, ' ').replace(/["“”`]/g, "'").replace(/[\\<>|{}\u0000-\u001f\u007f\u2028\u2029\u200b-\u200f\ufeff]+/g, ' ').replace(/\s+/g, ' ').trim();
  return v.length > max ? v.slice(0, max).replace(/\s+\S*$/, '').trim() || v.slice(0, max) : v;
};
export { clean as cleanLabel };

/** "cart-count", "cartCount", "com.demo:id/user_name" -> "cart count", "user name". */
function humanize(id: string): string {
  return id.replace(/^.*[:/]/, '').replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase();
}

/** An identifier a developer gave the element (test id, id, name), when a recorded locator relies on one. */
function givenId(t: ElementTarget): string {
  for (const s of t.selectors) {
    if (s.strategy === 'testid' || s.strategy === 'accessibilityId' || s.strategy === 'id') return humanize(s.value);
    const m = s.strategy === 'css' ? /^#([A-Za-z][\w-]*)$/.exec(s.value) ?? /^\[(?:data-[\w-]+|name|id)="([^"]+)"\]$/.exec(s.value) : null;
    if (m) return humanize(m[1]);
  }
  return humanize(t.attributes?.['data-testid'] ?? t.attributes?.name ?? '');
}

export function nounOf(t: ElementTarget): string {
  const role = (t.role ?? '').toLowerCase();
  const tag = String(t.tagName ?? '').toLowerCase();
  if (/^(input)$/.test(tag) && t.inputType) {
    const byType: Record<string, string> = { checkbox: 'checkbox', radio: 'option', submit: 'button', button: 'button', reset: 'button', file: 'file field' };
    if (byType[t.inputType]) return byType[t.inputType];
  }
  if (NOUN[role]) return NOUN[role];
  if (/\.|^XCUIElementType/i.test(t.tagName ?? '')) return NATIVE_NOUN.find(([re]) => re.test(t.tagName))?.[1] ?? 'element';
  return NOUN[tag] ?? 'element';
}

const ORDINAL = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];

/** What the container is about, for an element that was only unique inside it: Add to cart … for "Blue shoe". */
function scopeOf(s: SelectorCandidate | undefined): string {
  for (let p = s?.parent; p; p = p.parent) {
    const v = p.options?.hasText ?? p.options?.name ?? (p.strategy === 'text' ? p.value : undefined);
    if (v) return clean(v, 32);
  }
  return s?.options?.hasText ? clean(s.options.hasText, 32) : '';
}

/** The name a locator looks for: imported tests may carry nothing else. */
function inSelector(s: SelectorCandidate | undefined): string {
  if (!s) return '';
  if (['label', 'placeholder', 'text', 'title', 'alt'].includes(s.strategy)) return s.value;
  return s.options?.name ?? s.options?.hasText ?? '';
}

/** Readable name of an element: phrase for sentences, words for an identifier. */
export function nameElement(t: ElementTarget): { phrase: string; words: string[] } {
  const noun = nounOf(t);
  const tag = String(t.tagName ?? '').toLowerCase();
  const own = clean(t.attributes?.['aria-label'] || (CONTENT_ROLES.has((t.role ?? '').toLowerCase()) || (!t.role && CONTENT_ONLY.has(tag)) ? '' : t.accessibleName) || t.attributes?.placeholder);
  const sel = t.selectors[0];
  const label = own || clean(givenId(t)) || clean(t.accessibleName || t.text) || clean(inSelector(sel));
  const nth = sel?.options?.nth;
  const which = nth !== undefined && nth >= 0 ? `${ORDINAL[nth] ?? `number ${nth + 1}`} ` : '';
  const scope = scopeOf(sel);
  // "submit button" + button, "error message" + message: say it once.
  const said = label.toLowerCase().endsWith(noun.toLowerCase());
  const phrase = `the ${which}${label ? `"${label}"${said ? '' : ` ${noun}`}` : noun}${scope && scope.toLowerCase() !== label.toLowerCase() ? ` for "${scope}"` : ''}`;
  return { phrase, words: words(`${which}${label} ${said ? '' : noun} ${scope && scope !== label ? `for ${scope}` : ''}`) };
}

/** ASCII words for identifiers. "Größe wählen" -> ["groesse"…] is not attempted: accents are dropped, other scripts give no words. */
export function words(s: string): string[] {
  const w = s.replace(/ß/g, 'ss').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/['’]/g, '').split(/[^A-Za-z0-9]+/).filter(Boolean).map((x) => x.toLowerCase());
  const out: string[] = [];
  let len = 0;
  for (const x of w) { if (len + x.length > 48 && out.length) break; out.push(x.slice(0, 48)); len += x.length + 1; }
  return out;
}

export const camel = (w: string[]) => w.map((x, i) => (i ? x[0].toUpperCase() + x.slice(1) : x)).join('');
export const pascalWords = (w: string[]) => w.map((x) => x[0].toUpperCase() + x.slice(1)).join('');
export const snake = (w: string[]) => w.join('_');

const GENERIC = new Set(['index', 'home', 'default', 'main']);
const VERBS = new Set(['edit', 'new', 'list', 'details', 'detail', 'view', 'show', 'create', 'add', 'delete', 'update']);
const isId = (s: string) => /^\d+$/.test(s) || /^[0-9a-f]{8}-[0-9a-f-]{20,}$/i.test(s) || (/\d/.test(s) && /^[\w-]{12,}$/.test(s) && !/-[a-z]{3,}/i.test(s)) || /\$\{/.test(s);

/** Page name from a URL: /account/login.html -> "Login", /orders/123/edit -> "Orders Edit", / -> "Home". */
export function pageName(url: string): string {
  let p = url;
  try { const u = new URL(url); p = /^#!?\/./.test(u.hash) ? u.hash.replace(/^#!?/, '').split('?')[0] : u.pathname; } catch { p = url.replace(/^[a-z]+:\/\/[^/]+/i, '').split(/[?#]/)[0]; }
  const segs = p.split('/').map((s) => { try { return decodeURIComponent(s); } catch { return s; } }).map((s) => s.replace(/\.(html?|php|aspx?|jsp|do|action)$/i, '')).filter((s) => s && !isId(s));
  while (segs.length && GENERIC.has(segs[segs.length - 1].toLowerCase())) segs.pop();
  if (!segs.length) return 'Home';
  const last = segs[segs.length - 1];
  const pick = VERBS.has(last.toLowerCase()) && segs.length > 1 ? segs.slice(-2) : [last];
  const w = words(pick.join(' ')).slice(0, 4);
  return w.length ? w.map((x) => x[0].toUpperCase() + x.slice(1)).join(' ') : 'Page';
}
