import type { ElementTarget, SelectorCandidate } from '../model/actions.js';

/**
 * Recorded locators -> W3C WebDriver locators (CSS selector or XPath).
 *
 * healwright records Playwright-style locators (role + accessible name, label,
 * text…). Selenium, WebdriverIO and Cypress only understand CSS and XPath, so
 * every exporter for those frameworks goes through this one translation.
 *
 * Exact translations: testid, css, xpath, placeholder, alt, title.
 * Approximate ones (marked `approximate`): role, label and text. They are
 * written as XPath that follows the same rules for the common cases (implicit
 * ARIA roles of HTML elements, <label for>, wrapping labels, aria-label), but
 * not the full accessible-name computation a browser does. The best candidate
 * is picked per target: the first exact one among the recorded ones, else the
 * first approximate one.
 */
export interface WdLocator {
  using: 'css selector' | 'xpath';
  value: string;
  /** 0-based index among the matches (find elements, then take this one). */
  index?: number;
  /** True when the translation may match differently from the recorded locator. */
  approximate?: boolean;
  /** Recorded strategy this came from. */
  strategy: SelectorCandidate['strategy'];
}

/** CSS attribute selector value: always double-quoted, quotes and backslashes escaped, line breaks as escapes. */
export const cssString = (s: string) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\a ').replace(/\r/g, '\\d ')}"`;

/** XPath 1.0 string literal for any text (uses concat() when the text has both quote kinds). */
export function xpathLit(s: string): string {
  const v = String(s).replace(/[\r\n]+/g, ' ');
  if (!v.includes("'")) return `'${v}'`;
  if (!v.includes('"')) return `"${v}"`;
  return `concat(${v.split("'").map((p) => `'${p}'`).join(`, "'", `)})`;
}

const NORM = 'normalize-space(.)';
/** Text match on an expression: exact equality, or substring (Playwright's default for names and text). */
const textMatch = (expr: string, text: string, exact?: boolean) => (exact ? `${expr}=${xpathLit(text)}` : `contains(${expr}, ${xpathLit(text)})`);

/** HTML elements with an implicit ARIA role, as XPath self:: conditions. */
const IMPLICIT_ROLES: Record<string, string> = {
  button: "self::button or (self::input and (@type='button' or @type='submit' or @type='reset' or @type='image'))",
  link: 'self::a[@href] or self::area[@href]',
  textbox: "self::textarea or (self::input and (not(@type) or @type='text' or @type='email' or @type='tel' or @type='url' or @type='password') and not(@list))",
  searchbox: "self::input[@type='search']",
  checkbox: "self::input[@type='checkbox']",
  radio: "self::input[@type='radio']",
  combobox: 'self::select[not(@multiple)] or self::input[@list]',
  listbox: 'self::select[@multiple] or self::datalist',
  option: 'self::option',
  heading: 'self::h1 or self::h2 or self::h3 or self::h4 or self::h5 or self::h6',
  img: 'self::img[not(@alt) or @alt!=\'\']',
  list: 'self::ul or self::ol',
  listitem: 'self::li',
  table: 'self::table',
  row: 'self::tr',
  cell: 'self::td',
  columnheader: 'self::th',
  navigation: 'self::nav',
  main: 'self::main',
  dialog: 'self::dialog',
  form: 'self::form',
  region: 'self::section[@aria-label or @aria-labelledby]',
  article: 'self::article',
  banner: 'self::header',
  contentinfo: 'self::footer',
  complementary: 'self::aside',
  spinbutton: "self::input[@type='number']",
  slider: "self::input[@type='range']",
  progressbar: 'self::progress',
  separator: 'self::hr',
  paragraph: 'self::p',
};

/** Roles whose accessible name comes from a <label> (form controls). */
const LABELLED = new Set(['textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'spinbutton', 'slider', 'switch']);
/** Roles named only by aria-label / aria-labelledby (landmarks and containers). */
const ARIA_ONLY = new Set(['navigation', 'region', 'dialog', 'form', 'main', 'banner', 'contentinfo', 'complementary', 'table', 'list', 'group', 'search']);

/** Accessible-name sources for a role, in the order a browser checks them (the common cases). */
function nameMatch(role: string, name: string, exact?: boolean): string {
  const t = (e: string) => textMatch(e, name, exact);
  const aria = [t('normalize-space(@aria-label)'), `@aria-labelledby=//*[${t(NORM)}]/@id`];
  if (LABELLED.has(role)) return [...aria, `@id=//label[${t(NORM)}]/@for`, `ancestor::label[${t(NORM)}]`, t('normalize-space(@title)'), t('normalize-space(@placeholder)'),
    // <div role="checkbox">Express</div>: these are named by their own text too.
    ...(['checkbox', 'radio', 'switch'].includes(role) ? [`(@role and ${t(NORM)})`] : [])].join(' or ');
  if (ARIA_ONLY.has(role)) return aria.join(' or ');
  if (role === 'img') return [t('normalize-space(@alt)'), ...aria, t('normalize-space(@title)')].join(' or ');
  // Named by content: buttons, links, headings, cells, options… (input buttons by their value).
  return [...aria, t(NORM), t('normalize-space(@value)'), t('normalize-space(@title)')].join(' or ');
}

/**
 * A simple CSS selector as XPath: tag, #id, .class, [attr], [attr="v"], with
 * descendant (space) and child (>) combinators. Null for anything else
 * (pseudo-classes, lists, other combinators).
 */
export function cssToXPath(css: string): string | null {
  const tokens = css.trim().split(/\s*(>)\s*|\s+/).filter((x) => x !== undefined && x !== '');
  let out = '';
  let axis = '//';
  for (const tok of tokens) {
    if (tok === '>') { axis = '/'; continue; }
    const m = /^([a-zA-Z][\w-]*|\*)?((?:#[\w-]+|\.[\w-]+|\[[\w-]+(?:[~|^$*]?=(?:"[^"]*"|'[^']*'|[\w-]+))?\])*)$/.exec(tok);
    if (!m) return null;
    const preds: string[] = [];
    for (const p of m[2].match(/#[\w-]+|\.[\w-]+|\[[^\]]+\]/g) ?? []) {
      if (p[0] === '#') preds.push(`@id=${xpathLit(p.slice(1))}`);
      else if (p[0] === '.') preds.push(`contains(concat(' ', normalize-space(@class), ' '), ${xpathLit(` ${p.slice(1)} `)})`);
      else {
        const a = /^\[([\w-]+)(?:([~|^$*]?=)(?:"([^"]*)"|'([^']*)'|([\w-]+)))?\]$/.exec(p);
        if (!a) return null;
        const v = a[3] ?? a[4] ?? a[5];
        if (!a[2]) preds.push(`@${a[1]}`);
        else if (a[2] === '=') preds.push(`@${a[1]}=${xpathLit(v)}`);
        else if (a[2] === '*=') preds.push(`contains(@${a[1]}, ${xpathLit(v)})`);
        else if (a[2] === '^=') preds.push(`starts-with(@${a[1]}, ${xpathLit(v)})`);
        else return null;
      }
    }
    out += `${axis}${(m[1] ?? '*').toLowerCase()}${preds.map((p) => `[${p}]`).join('')}`;
    axis = '//';
  }
  return out || null;
}

/** One candidate -> a WebDriver locator, or null when it cannot be expressed. */
export function toWebDriverLocator(sel: SelectorCandidate): WdLocator | null {
  const o = sel.options ?? {};
  let loc: WdLocator | null;
  switch (sel.strategy) {
    case 'css': loc = { using: 'css selector', value: sel.value, strategy: 'css' }; break;
    case 'xpath': loc = { using: 'xpath', value: sel.value, strategy: 'xpath' }; break;
    case 'testid': loc = { using: 'css selector', value: `[data-testid=${cssString(sel.value)}]`, strategy: 'testid' }; break;
    case 'placeholder': loc = o.exact ? { using: 'css selector', value: `[placeholder=${cssString(sel.value)}]`, strategy: 'placeholder' }
      : { using: 'xpath', value: `//*[${textMatch('@placeholder', sel.value)}]`, strategy: 'placeholder' }; break;
    case 'alt': loc = o.exact ? { using: 'css selector', value: `[alt=${cssString(sel.value)}]`, strategy: 'alt' }
      : { using: 'xpath', value: `//*[${textMatch('@alt', sel.value)}]`, strategy: 'alt' }; break;
    case 'title': loc = o.exact ? { using: 'css selector', value: `[title=${cssString(sel.value)}]`, strategy: 'title' }
      : { using: 'xpath', value: `//*[${textMatch('@title', sel.value)}]`, strategy: 'title' }; break;
    case 'text': {
      // The innermost element whose text matches (Playwright's getByText picks the smallest element).
      const m = textMatch(NORM, sel.value, o.exact);
      loc = { using: 'xpath', value: `//*[not(self::script or self::style or self::head or self::title)][${m}][not(.//*[${m}])]`, approximate: true, strategy: 'text' };
      break;
    }
    case 'label': {
      const m = textMatch(NORM, sel.value, o.exact);
      const field = 'self::input or self::textarea or self::select';
      loc = {
        using: 'xpath',
        value: `//*[@id=//label[${m}]/@for or ((${field}) and ancestor::label[${m}]) or ${textMatch('normalize-space(@aria-label)', sel.value, o.exact)} or @aria-labelledby=//*[${m}]/@id]`,
        approximate: true, strategy: 'label',
      };
      break;
    }
    case 'role': {
      const role = sel.value.toLowerCase();
      if (!/^[a-z]+$/.test(role)) return null;
      const implicit = IMPLICIT_ROLES[role];
      const roleCond = implicit ? `@role=${xpathLit(role)} or (not(@role) and (${implicit}))` : `@role=${xpathLit(role)}`;
      const name = o.name !== undefined ? `[${nameMatch(role, o.name, o.exact)}]` : '';
      loc = { using: 'xpath', value: `//*[${roleCond}]${name}`, approximate: true, strategy: 'role' };
      break;
    }
    default: return null; // native app locators
  }
  if (o.hasText !== undefined) {
    if (loc.using === 'css selector') {
      const x = cssToXPath(loc.value);
      if (!x) return null;
      loc = { ...loc, using: 'xpath', value: x };
    }
    loc = { ...loc, value: `${loc.value}[${textMatch(NORM, o.hasText)}]`, approximate: true };
  }
  if (sel.parent) {
    const p = toWebDriverLocator(sel.parent);
    if (!p) return null;
    loc = combine(p, loc);
    if (!loc) return null;
  }
  if (o.nth !== undefined && Number.isInteger(o.nth) && o.nth >= 0) loc = { ...loc, index: o.nth };
  return loc;
}

/** Child resolved inside parent. Null when the two kinds cannot be joined. */
function combine(parent: WdLocator, child: WdLocator): WdLocator | null {
  const approximate = parent.approximate || child.approximate || undefined;
  if (parent.using === 'css selector' && child.using === 'css selector' && parent.index === undefined && !parent.value.includes(',') && !child.value.includes(',')) {
    return { ...child, value: `${parent.value} ${child.value}`, approximate };
  }
  // Mixed kinds: join as XPath when the CSS side is simple enough to convert.
  if (parent.using !== child.using) {
    const p = parent.using === 'xpath' ? parent : (() => { const x = cssToXPath(parent.value); return x ? { ...parent, using: 'xpath' as const, value: x } : null; })();
    const c = child.using === 'xpath' ? child : (() => { const x = cssToXPath(child.value); return x ? { ...child, using: 'xpath' as const, value: x } : null; })();
    if (!p || !c) return null;
    return combine(p, c);
  }
  if (parent.using === 'xpath' && child.using === 'xpath' && child.value.startsWith('//')) {
    const p = parent.index !== undefined ? `(${parent.value})[${parent.index + 1}]` : `(${parent.value})`;
    return { ...child, value: `${p}${child.value}`, approximate };
  }
  return null;
}

export interface PickedLocator {
  primary: WdLocator;
  /** Other convertible candidates, best first (for comments, or fallback at run time). */
  fallbacks: WdLocator[];
}

/** The best WebDriver locator for an element, or null when no recorded candidate converts. */
export function pickWebDriverLocator(t: ElementTarget): PickedLocator | null {
  const all: Array<{ loc: WdLocator; score: number }> = [];
  for (const s of t.selectors) { const loc = toWebDriverLocator(s); if (loc) all.push({ loc, score: s.score ?? 0 }); }
  if (!all.length) return null;
  // An exact translation wins, unless it is only a weak structural path (e.g. /html/body/div[3]) and a
  // semantic locator was recorded: then the approximate role/label/text one is the safer bet.
  const strong = all.find(({ loc, score }) => !loc.approximate && (!(loc.strategy === 'css' || loc.strategy === 'xpath') || score >= 50));
  const primary = (strong ?? all[0]).loc;
  return { primary, fallbacks: all.map((a) => a.loc).filter((l) => l !== primary) };
}

/** Iframe chain as WebDriver locators (null entry = no convertible selector for that hop). */
export function framePathLocators(t: ElementTarget): Array<WdLocator | null> {
  return (t.framePath ?? []).map((hop) => {
    const picked = pickWebDriverLocator({ tagName: 'IFRAME', selectors: hop.selectors });
    if (picked) return picked.primary;
    if (hop.name) return { using: 'css selector', value: `iframe[name=${cssString(hop.name)}]`, strategy: 'css' } as WdLocator;
    return null;
  });
}
