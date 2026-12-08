import type { Action, Assertion } from '../../model/actions.js';
import { jsString } from '../../selectors/locator.js';
import type { WdLocator } from '../webdriver-locators.js';
import { oneLine, type Dialect, type El, type FileContext, type KeySpec, type ValuePart } from './common.js';
import { cypressKey } from './keys.js';

/**
 * Cypress (v12+) spec. Commands are queued, not awaited. XPath is resolved
 * with document.evaluate in a small helper, so no plugin is needed.
 * Cypress runs in one tab and cannot press Tab, so those steps are skipped.
 */
const s = jsString;
const get = (l: WdLocator) => (l.using === 'css selector' && !l.index ? `cy.get(${s(l.value)})` : `el(${s(l.using === 'xpath' ? 'xpath' : 'css')}, ${s(l.value)}${l.index ? `, ${l.index}` : ''})`);
const q = (l: WdLocator) => `${s(l.using === 'xpath' ? 'xpath' : 'css')}, ${s(l.value)}${l.index ? `, ${l.index}` : ''}`;
const val = (parts: ValuePart[]) => parts.map((p) => ('lit' in p ? s(p.lit) : `envValue(${s(p.env)}, ${s(p.fallback ?? '')})`)).join(' + ') || "''";
/**
 * Cypress 16 removed Cypress.env(): values come from cy.env(), which is a
 * command, so they are loaded in beforeEach (it finishes before the test body
 * queues its steps). Older Cypress versions fall back to Cypress.env().
 */
function envLoader(ctx: FileContext): string[] {
  const keys = [...new Set([...ctx.secrets, ...ctx.variables.map((v) => v.env)])];
  if (!keys.length) return [];
  const all = [...new Set(keys.flatMap((k) => [k, k.toLowerCase()]))];
  return [
    '  let env = {};',
    `  const envValue = (name, fallback) => env[name] ?? env[name.toLowerCase()] ?? fallback;`,
    '  beforeEach(() => {',
    `    const read = typeof cy.env === 'function' ? cy.env(${JSON.stringify(all)}) : cy.wrap(Cypress.env(), { log: false });`,
    '    read.then((values) => { env = values ?? {}; });',
    '  });',
    '',
  ];
}
const int = (n: number) => Math.trunc(n) || 0;
const typedKey = (k: KeySpec) => {
  const main = cypressKey(k.key);
  if (main === undefined) return undefined;
  return k.modifiers.map((m) => cypressKey(m)).join('') + main;
};

export const cypress: Dialect = {
  indent: '  ',
  bodyDepth: 2,
  comment: (t) => (t ? `// ${oneLine(t)}` : ''),
  open(ctx: FileContext) {
    return [
      `// ${oneLine(ctx.testName)}: exported by healwright for Cypress.`,
      `// Run: put this file in cypress/e2e and run "npx cypress run --spec cypress/e2e/${ctx.fileBase}.cy.js".`,
      ...(ctx.secrets.length ? [`// Secrets are read with cy.env (set CYPRESS_<NAME> in the environment): ${oneLine(ctx.secrets.join(', '))}`] : []),
      ...(ctx.variables.length ? [`// Test data can be overridden with: ${ctx.variables.map((v) => `CYPRESS_${v.env}`).join(', ')}`] : []),
      '',
      '/** First element matching a CSS selector or an XPath (0-based index), from the current document. */',
      'function find(doc, using, value, index = 0) {',
      "  if (using === 'xpath') return doc.evaluate(value, doc, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null).snapshotItem(index);",
      '  return doc.querySelectorAll(value)[index] ?? null;',
      '}',
      'function count(doc, using, value) {',
      "  if (using === 'xpath') return doc.evaluate(value, doc, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null).snapshotLength;",
      '  return doc.querySelectorAll(value).length;',
      '}',
      '/** Waits for the element (retrying like cy.get), then yields it. */',
      'function el(using, value, index = 0) {',
      '  return cy.document().should((doc) => { expect(find(doc, using, value, index), value).to.exist; }).then((doc) => cy.wrap(find(doc, using, value, index)));',
      '}',
      'function visible(using, value, index = 0) {',
      '  return cy.document().should((doc) => { const e = find(doc, using, value, index); expect(!!e && Cypress.dom.isVisible(e), `${value} visible`).to.be.true; });',
      '}',
      'function hidden(using, value, index = 0) {',
      '  return cy.document().should((doc) => { const e = find(doc, using, value, index); expect(!e || !Cypress.dom.isVisible(e), `${value} hidden`).to.be.true; });',
      '}',
      "const norm = (t) => String(t ?? '').replace(/\\s+/g, ' ').trim();",
      "/** type() treats { as a key sequence: escape it in typed text. */",
      "const typed = (t) => String(t).replace(/\\{/g, '{{}');",
      'function fill(chain, value) {',
      '  chain.clear().then(($e) => { if (value) cy.wrap($e).type(typed(value), { delay: 0 }); });',
      '}',
      '',
      `describe(${s(ctx.testName)}, () => {`,
      ...envLoader(ctx),
      "  it('runs the recorded steps', () => {",
    ];
  },
  close: () => ['  });', '});'],
  tryOpen: () => [],
  finallyOpen: () => ['// Cypress stops at the first failing command, so these run only when every step above passed.'],
  tryClose: () => [],
  goto: (u) => [`cy.visit(${val(u)});`],
  back: () => ["cy.go('back');"],
  forward: () => ["cy.go('forward');"],
  refresh: () => ['cy.reload();'],
  click(el, o) {
    const m = (o.modifiers ?? []).map((x) => ({ Control: 'ctrlKey', Shift: 'shiftKey', Alt: 'altKey', Meta: 'metaKey' })[x]).filter(Boolean);
    return [`${get(el.loc)}.click(${m.length ? `{ ${m.map((x) => `${x}: true`).join(', ')} }` : ''});`];
  },
  dblclick: (el) => [`${get(el.loc)}.dblclick();`],
  rightClick: (el) => [`${get(el.loc)}.rightclick();`],
  hover: (el) => [`${get(el.loc)}.trigger('mouseover'); // Cypress has no real hover; this fires the mouse events`],
  type: (el, v) => [`fill(${get(el.loc)}, ${val(v)});`],
  clear: (el) => [`${get(el.loc)}.clear();`],
  press(el, k) {
    const seq = typedKey(k);
    if (seq === undefined) return [`// Not exported: Cypress cannot press ${oneLine([...k.modifiers, k.key].join('+'))}`];
    return [`${el ? get(el.loc) : "cy.get('body')"}.type(${s(seq)});`];
  },
  select: (el, values) => [`${get(el.loc)}.select(${values.length === 1 ? val(values[0]) : `[${values.map(val).join(', ')}]`});`],
  setChecked: (el, c) => [`${get(el.loc)}.${c ? 'check' : 'uncheck'}();`],
  upload: (el, files) => [`${get(el.loc)}.selectFile(${files.length === 1 ? s(files[0]) : `[${files.map(s).join(', ')}]`}); // paths relative to the project root`],
  scroll: (el, x, y) => [`${el ? get(el.loc) : 'cy'}.scrollTo(${int(x)}, ${int(y)});`],
  dragTo: () => ['// Not exported: Cypress has no built-in drag and drop (use @4tw/cypress-drag-drop or trigger mouse events)'],
  sleep: (ms) => [`cy.wait(${Math.max(0, int(ms))}); // prefer an assertion over a fixed wait`],
  waitLoad: () => ["cy.document().its('readyState').should('eq', 'complete');"],
  waitUrl: (p) => [`cy.url().should('match', new RegExp(${s(p)}));`],
  waitVisible: (el, v) => [`${v ? 'visible' : 'hidden'}(${q(el.loc)});`],
  assert(a: Assertion, el, expected) {
    const e = val(expected);
    const not = a.negate ? 'not.' : '';
    const L = el ? get(el.loc) : '';
    const rx = `new RegExp(${e})`;
    switch (a.kind) {
      case 'url': return [a.regex ? `cy.url().should('${not}match', ${rx});` : `cy.url().should('${not}eq', ${e});`];
      case 'title': return [a.regex ? `cy.title().should('${not}match', ${rx});` : `cy.title().should('${not}eq', ${e});`];
      case 'visible': return [`${a.negate ? 'hidden' : 'visible'}(${q(el!.loc)});`];
      case 'hidden': return [`${a.negate ? 'visible' : 'hidden'}(${q(el!.loc)});`];
      case 'enabled': return [`${L}.should('${not}be.enabled');`];
      case 'disabled': return [`${L}.should('${not}be.disabled');`];
      case 'checked': return [`${L}.should('${not}be.checked');`];
      case 'containsText': return [a.regex ? `${L}.invoke('text').should('${not}match', ${rx});` : `${L}.should('${not}contain.text', ${e});`];
      case 'hasText': return [a.regex ? `${L}.invoke('text').should('${not}match', ${rx});` : `${L}.should(($e) => expect(norm($e.text()))${a.negate ? '.not' : ''}.to.eq(norm(${e})));`];
      case 'value': return [a.regex ? `${L}.invoke('val').should('${not}match', ${rx});` : `${L}.should('${not}have.value', ${e});`];
      case 'attribute': return [a.regex ? `${L}.invoke('attr', ${s(a.attribute ?? '')}).should('${not}match', ${rx});` : `${L}.should('${not}have.attr', ${s(a.attribute ?? '')}, ${e});`];
      case 'count': return [`cy.document().should((doc) => expect(count(doc, ${s(el!.loc.using === 'xpath' ? 'xpath' : 'css')}, ${s(el!.loc.value)}))${a.negate ? '.not' : ''}.to.eq(${int(Number(a.expected))}));`];
    }
    return [];
  },
  beforePopup: () => [],
  afterPopup: () => ['// Cypress runs in one tab: the page this step opened in a new tab is not followed'],
  switchTab: () => [],
  closeTab: () => [],
  dialog: (accept) => (accept ? ['// Cypress accepts alerts and confirm dialogs on its own'] : ['// Not exported: dismissing a dialog needs cy.on(\'window:confirm\', () => false) before the step']),
  screenshot: (file, el) => [`${el ? get(el.loc) : 'cy'}.screenshot(${s(file.replace(/\.png$/, ''))});`],
};

/** Steps Cypress cannot run at all. */
export function cypressUnsupported(a: Action): string | undefined {
  if (a.target?.framePath?.length) return `Step "${a.name ?? a.type}" is inside an iframe, which Cypress cannot reach without a plugin (cypress-iframe).`;
  if (a.type === 'switchTab' || a.type === 'closeTab' || a.pageAlias !== 'page') return 'Cypress runs in a single tab, so steps in other tabs are not exported.';
  return undefined;
}
