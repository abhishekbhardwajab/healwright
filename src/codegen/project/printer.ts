import { framePathLocators, pickWebDriverLocator, toWebDriverLocator, xpathLit, type WdLocator } from '../webdriver-locators.js';
import { toW3C } from '../../mobile/source.js';
import { words } from './words.js';
import type { ElementTarget, SelectorCandidate } from '../../model/actions.js';
import type { Part, ProjectElement, StepDef } from './types.js';

/** What the three language printers share: names, sentence patterns, and locators as CSS/XPath or app locators. */

/** Free names in one scope: login, login2, login3… */
export class Names {
  private used = new Set<string>();
  constructor(reserved: Iterable<string> = []) { for (const r of reserved) this.used.add(r.toLowerCase()); }
  take(name: string): string {
    let n = name;
    for (let i = 2; this.used.has(n.toLowerCase()); i++) n = `${name}${/\d$/.test(name) ? '_' : ''}${i}`;
    this.used.add(n.toLowerCase());
    return n;
  }
}

/** Identifier words for an element; never empty and never starting with a digit. */
export function elementWords(e: ProjectElement): string[] {
  const w = e.words.length ? e.words : ['element'];
  return /^\d/.test(w[0]) ? ['element', ...w] : w;
}

/** Words for the method behind a sentence: "I click the "Log in" button" -> click log in button. */
export function methodWords(d: StepDef): string[] {
  const drop = new Set(['I', 'the', 'a', 'an', 'in', 'into', 'is', 'to', 'on', 'of', 'by', 'with', 'as']);
  // Names in quotes and names of pages stay whole: the "Sign in" steps, on the Sign In page.
  let w = d.parts.map((p) => (typeof p === 'string' ? p : ' ')).join('').split('"').flatMap((t, i) => words(i % 2 === 1 ? t : t.split(/\s+/).filter((x) => !drop.has(x)).join(' ')));
  if (!w.length) w = ['step'];
  if (w.join() === 'open') w.push('page');
  return /^\d/.test(w[0]) ? ['step', ...w] : w;
}

/** A Cucumber expression (Java and TypeScript). */
export function cucumberExpression(parts: Part[]): string {
  return parts.map((p) => (typeof p === 'string' ? p.replace(/[\\/(){}]/g, '\\$&') : 'text' in p ? '{string}' : 'int' in p ? '{int}' : '')).join('');
}

/** A behave "parse" pattern: names in braces, literal braces doubled. */
export function parsePattern(parts: Part[], ident: (name: string) => string): string {
  return parts.map((p) => (typeof p === 'string' ? p.replace(/[{}]/g, '$&$&') : 'text' in p ? `{${ident(p.text)}:Text}` : 'int' in p ? `{${ident(p.int)}:d}` : '')).join('');
}

export const paramsOf = (parts: Part[]): Array<{ name: string; type: 'text' | 'int' }> => parts.flatMap<{ name: string; type: 'text' | 'int' }>((p) => (typeof p === 'object' && 'text' in p ? [{ name: p.text, type: 'text' }] : typeof p === 'object' && 'int' in p ? [{ name: p.int, type: 'int' }] : []));

export interface WebLocator { main: WdLocator; frames: WdLocator[]; shadow: boolean; /** Another recorded locator of the same element, tried when the first finds nothing. */ backup?: WdLocator; approximate: boolean; missing: boolean }

/**
 * A recorded role, label or text locator as the XPath a person would write:
 * //button[contains(normalize-space(), 'Log in')]. The general translation has
 * to allow for every element that can be a button; here the recorded element
 * says which one it is. Null when that is not certain.
 */
function shortLocator(t: ElementTarget, sel: SelectorCandidate): WdLocator | null {
  const o = sel.options ?? {};
  const tag = String(t.tagName ?? '').toLowerCase();
  const a = t.attributes ?? {};
  const name = sel.strategy === 'role' ? o.name : sel.strategy === 'label' || sel.strategy === 'text' ? sel.value : undefined;
  if (!name || o.nth !== undefined || o.hasText !== undefined || sel.parent || !HTML_TAGS.has(tag)) return null;
  const match = (what: string) => (o.exact ? `${what}=${xpathLit(name)}` : `contains(${what}, ${xpathLit(name)})`);
  const xpath = (value: string): WdLocator => ({ using: 'xpath', value, approximate: true, strategy: sel.strategy });
  const holds = (v: string | undefined) => { const n = (v ?? '').replace(/\s+/g, ' ').trim(); return o.exact ? n === name : n.includes(name); };
  if (sel.strategy !== 'text') {
    if (a['aria-label']) return holds(a['aria-label']) ? xpath(`//${tag}[${match('@aria-label')}]`) : null;
    if (a['aria-labelledby']) return null;
    if (tag === 'input' && /^(submit|button|reset|image)$/.test(t.inputType ?? '')) return null;
    if (['input', 'select', 'textarea'].includes(tag)) {
      if (a.title || (sel.strategy === 'role' && a.placeholder && holds(a.placeholder))) return null; // could be named by those
      const type = /^(checkbox|radio)$/.test(t.inputType ?? '') ? `[@type='${t.inputType}']` : '';
      return xpath(`//${tag}${type}[@id=//label[${match('normalize-space()')}]/@for or ancestor::label[${match('normalize-space()')}]]`);
    }
    if (sel.strategy === 'label') return null;
  }
  if (!holds(t.text)) return null;
  const role = a.role && sel.strategy === 'role' ? `[@role=${xpathLit(a.role)}]` : '';
  return xpath(`//${tag}${role}[${match('normalize-space()')}]${/^(div|span|section|article|ul|ol|li|table|td|form)$/.test(tag) && sel.strategy === 'text' ? `[not(.//*[${match('normalize-space()')}])]` : ''}`);
}
const HTML_TAGS = new Set('a button h1 h2 h3 h4 h5 h6 p span div li td th label input select textarea strong em b i small summary legend figcaption dt dd option section article ul ol table form nav pre code output'.split(' '));

/**
 * A backup has to rely on something else than the main locator, and never on
 * the position in the page: that may be another element by then.
 */
function canBackUp(sel: SelectorCandidate, main: SelectorCandidate | undefined): boolean {
  const words = (x: SelectorCandidate | undefined) => (x?.strategy === 'role' ? x.options?.name : x?.strategy === 'text' ? x.value : undefined);
  return sel !== main && (sel.score ?? 0) >= 50 && !(words(main) !== undefined && words(sel) === words(main));
}

/** The element with only its backup locator, for Playwright. */
export function backupTarget(t: ElementTarget): ElementTarget | null {
  const sel = t.selectors.find((x) => canBackUp(x, t.selectors[0]));
  return sel ? { ...t, selectors: [sel] } : null;
}

/** The locator for Selenium (and Appium on a phone's browser). */
export function webLocator(e: ProjectElement): WebLocator {
  const t = e.target;
  const picked = pickWebDriverLocator(t);
  const all = t.selectors.flatMap((sel) => { const long = toWebDriverLocator(sel); return long ? [{ long, use: shortLocator(t, sel) ?? long, sel }] : []; });
  let main = picked ? all.find((l) => l.long.using === picked.primary.using && l.long.value === picked.primary.value && l.long.index === picked.primary.index)!.use : undefined;
  // XPath cannot look inside shadow DOM: prefer CSS there.
  if (t.inShadowDom && main?.using === 'xpath') main = all.find((l) => l.use.using === 'css selector')?.use ?? main;
  const mainSelector = all.find((l) => l.use === main)?.sel;
  const backup = all.find(({ use, sel }) => use.value !== main?.value && use.index === undefined && !(t.inShadowDom && use.using === 'xpath') && canBackUp(sel, mainSelector))?.use;
  return {
    main: main ?? { using: 'css selector', value: String(t.tagName || '*').toLowerCase().replace(/[^a-z0-9-]/g, '') || '*', strategy: 'css' },
    frames: framePathLocators(t).map((f) => f ?? { using: 'css selector', value: 'iframe', strategy: 'css' }),
    shadow: !!t.inShadowDom, backup, approximate: !!main?.approximate, missing: !main,
  };
}

/** The locator for a native app: W3C strategy name and value. */
export function appLocator(e: ProjectElement): { using: string; value: string; backup?: { using: string; value: string } } {
  const all = e.target.selectors.flatMap((s) => { try { return [toW3C(s, e.platform)]; } catch { return []; } });
  const main = all[0] ?? { using: 'xpath', value: `//${/^[\w.]+$/.test(e.target.tagName) ? e.target.tagName : '*'}` };
  return { ...main, backup: all.find((l) => l.using !== main.using || l.value !== main.value) };
}

/** Parameter names of one sentence as identifiers of the language ("class" cannot be one in Java). */
export function parameterNames(parts: Part[], reserved: string[], style: (w: string[]) => string): Map<string, string> {
  const names = new Names(reserved);
  return new Map(paramsOf(parts).map((p) => { const w = words(p.name); return [p.name, names.take(style(!w.length ? ['value'] : /^\d/.test(w[0]) ? ['value', ...w] : w))]; }));
}

/** Files and classes of a page: "Login" -> LoginPage; elements used on several pages -> SharedElements. */
export function pageClassWords(page: string): string[] {
  if (page === 'All') return ['locators'];
  if (page === 'Shared') return ['shared', 'elements'];
  return [...words(page), page === 'App' ? 'screen' : 'page'];
}
export function stepsClassWords(file: string): string[] {
  return file === 'All' ? ['steps'] : [...words(file), 'steps'];
}
