import type { ElementTarget, SelectorCandidate } from '../model/actions.js';
import { elementKind } from '../ai/guard.js';

/**
 * Is the element a fallback locator found really the recorded one?
 *
 * Some recorded locators describe the element itself (test id, role + name,
 * label, id). Others only describe where it sat: "the first button in this
 * box". When an element is removed, a position still matches exactly one
 * element: its neighbour. So a position-only fallback is used only when the
 * element found there still carries the recorded name, or when nothing was
 * recorded that it could be compared with (then the fix is flagged).
 */

/** What an engine reads from the live element. */
export interface LiveElement {
  tag: string;
  role?: string;
  type?: string;
  /** Every text that could be the element's name: label, aria-label, content, placeholder, title... */
  names: string[];
}

export interface IdentityVerdict {
  /** False: this is a different element, do not use it. */
  ok: boolean;
  /** Why it was refused. */
  reason?: string;
  /** Why a person should look before the fix is saved. */
  flag?: string;
}

/**
 * Page-side reader, kept as source text: it runs through Playwright and
 * through WebDriver, and must not pick up helpers a bundler adds.
 */
export const LIVE_ELEMENT_SOURCE = `(el) => {
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const content = (n, skipHidden) => {
    let out = '';
    for (const c of n.shadowRoot ? [...n.shadowRoot.childNodes, ...n.childNodes] : n.childNodes) {
      if (c.nodeType === 3) out += c.textContent;
      else if (c.nodeType === 1 && !/^(SCRIPT|STYLE|NOSCRIPT)$/.test(c.tagName)) {
        if (skipHidden && c.getAttribute('aria-hidden') === 'true') continue;
        out += c.getAttribute('aria-label') || c.getAttribute('alt') || (c.tagName === 'title' ? c.textContent : content(c, skipHidden));
      }
    }
    return out;
  };
  const tag = el.tagName.toLowerCase();
  const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : undefined;
  const names = [el.getAttribute('aria-label'), el.getAttribute('alt'), el.getAttribute('title'), el.getAttribute('placeholder')];
  const by = el.getAttribute('aria-labelledby');
  if (by) names.push(by.split(/\\s+/).map((id) => { const e = el.getRootNode().querySelector('#' + CSS.escape(id)); return e ? content(e, false) : ''; }).join(' '));
  for (const l of el.labels || []) names.push(content(l, false), content(l, true));
  if (type && /^(submit|button|reset)$/.test(type)) names.push(el.value);
  if (!/^(input|select|textarea)$/.test(tag)) names.push(content(el, false), content(el, true));
  return { tag, type, role: el.getAttribute('role') || undefined, names: [...new Set(names.map(norm).filter(Boolean))].map((n) => n.slice(0, 300)) };
}`;

/** The same reader as a function, which is what Playwright's locator.evaluate needs to pass the element in. */
export const readLiveElement = new Function('el', `return (${LIVE_ELEMENT_SOURCE})(el);`) as (el: Element) => LiveElement;

/** Attributes that say what kind of element it is or how it looks, not which one it is. */
const DESCRIPTIVE_ATTR = /^(class|style|type|role|tabindex|disabled|hidden|checked|selected|classname|enabled|index)$/i;

function cssIdentifies(css: string): boolean {
  // Blank out escapes and quoted values so the structure can be read safely.
  const plain = css.replace(/\\./g, '_').replace(/"[^"]*"|'[^']*'/g, 'q');
  const list = plain.split(',');
  return list.every((part) => {
    const last = part.trim().split(/\s*[>+~]\s*|\s+/).pop() ?? '';
    if (last.includes('#')) return true;
    if (/:nth-|:first-|:last-|>>/.test(part)) return false;
    if (/:(has-text|text|text-is|text-matches)\(/.test(last)) return true;
    if (/\[href=["']?(#|javascript:)/i.test(css)) return false;
    return [...last.matchAll(/\[\s*([\w:-]+)/g)].some((m) => !DESCRIPTIVE_ATTR.test(m[1]));
  });
}

function xpathIdentifies(xpath: string): boolean {
  const plain = xpath.replace(/"[^"]*"|'[^']*'/g, 'q');
  if (/\[\s*\d+\s*\]|\b(position|last)\(\)/.test(plain)) return false;
  const predicates = (plain.split('/').pop() ?? '').match(/\[.*\]/)?.[0] ?? '';
  return /\btext\(\)|(\(|,|\[|\s)\.\s*[=,)]/.test(predicates) || [...predicates.matchAll(/@([\w:-]+)/g)].some((m) => !DESCRIPTIVE_ATTR.test(m[1]));
}

/** True when the locator says which element it wants; false when it only gives a kind, a style or a position. */
export function identifiesElement(sel: SelectorCandidate): boolean {
  const o = sel.options ?? {};
  // Several elements matched while recording, so matching one now proves nothing.
  if (o.nth !== undefined || (sel.matchCount ?? 1) > 1) return false;
  if (sel.notes?.some((n) => /looks generated/.test(n))) return false;
  if (sel.parent && !identifiesElement(sel.parent)) return false;
  if (o.hasText) return true;
  switch (sel.strategy) {
    case 'role': return !!o.name;
    case 'css': return cssIdentifies(sel.value);
    case 'xpath': return xpathIdentifies(sel.value);
    case 'className': return false;
    default: return true;
  }
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** The name a locator carries, if it finds elements by what people read. */
function nameIn(s: SelectorCandidate): string | undefined {
  if (s.strategy === 'role') return s.options?.name;
  return ['label', 'placeholder', 'alt', 'title', 'text', 'name'].includes(s.strategy) ? s.value : undefined;
}

function recordedNames(t: ElementTarget): Set<string> {
  const all = [t.accessibleName, t.text, ...t.selectors.map(nameIn)];
  return new Set(all.filter((x): x is string => !!x).map(norm).filter(Boolean));
}

/** Other elements shared the name when the step was recorded ("Delete" in every row), so the name alone is no proof. */
function nameWasShared(t: ElementTarget): boolean {
  const named = t.selectors.filter(nameIn);
  const single = (s: SelectorCandidate) => !s.parent && s.options?.nth === undefined && (s.matchCount ?? 1) <= 1;
  return named.length > 0 && !named.some(single);
}

const quote = (s: string) => `"${s.length > 60 ? s.slice(0, 59) + '…' : s}"`;

/** Decides whether `live`, found through the fallback locator `sel`, may stand in for the recorded target. */
export function checkIdentity(t: ElementTarget, sel: SelectorCandidate, live: LiveElement): IdentityVerdict {
  const before = elementKind({ tag: t.tagName, role: t.role, type: t.inputType });
  const after = elementKind({ tag: live.tag, role: live.role, type: live.type });
  const kindFlag = before !== 'other' && after !== before ? `element kind changed (${before} → ${after})` : undefined;
  if (identifiesElement(sel)) return { ok: true, flag: kindFlag };

  const wanted = recordedNames(t);
  const found = live.names.map(norm).filter(Boolean);
  if (wanted.size) {
    const recorded = t.accessibleName ?? t.text ?? [...wanted][0];
    if (!found.some((n) => wanted.has(n))) {
      return { ok: false, reason: `a different element is in that position now: ${live.names[0] ? quote(live.names[0]) : `<${live.tag}> with no name`} instead of ${quote(recorded)}` };
    }
    if (nameWasShared(t)) return { ok: false, reason: `several elements are named ${quote(recorded)}, so its position does not show which one this is` };
    return { ok: true, flag: kindFlag ?? 'found by position; only the name matches' };
  }
  // The recorder always stores attributes, so no name there means the element had none.
  if (t.attributes && found.some((n) => n.length <= 60)) {
    return { ok: false, reason: `a different element is in that position now: ${quote(live.names[0])}, and the recorded one had no name` };
  }
  if (kindFlag) return { ok: false, reason: kindFlag };
  return { ok: true, flag: 'found by position only; the recording has no name to compare' };
}

/** Review reason for any locator fix on a check: it changes what the test verifies. */
export const CHECK_STEP_FLAG = 'this step is a check, so a new locator changes what the test verifies';

/** Flags for a locator fix, given the step type. */
export function healFlags(actionType: string, ...flags: Array<string | undefined>): { riskFlags?: string[] } {
  const all = [...flags, actionType === 'assert' || actionType === 'snapshot' ? CHECK_STEP_FLAG : undefined].filter((x): x is string => !!x);
  return all.length ? { riskFlags: all } : {};
}
