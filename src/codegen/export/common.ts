import type { Action, Assertion, ElementTarget, TestCase } from '../../model/actions.js';
import { describeAction } from '../../model/actions.js';
import { flattenFlows } from '../../flows/resolve.js';
import { framePathLocators, pickWebDriverLocator, type WdLocator } from '../webdriver-locators.js';

/**
 * Shared walker for the WebDriver-family exporters (Selenium in four languages,
 * WebdriverIO, Cypress). It turns the action model into a sequence of calls on
 * a Dialect, which only knows how to print one operation in its language. So
 * every exporter handles popups, frames, clean-up steps, variables and secrets
 * the same way, and a new language is one Dialect.
 */

/** A text value in generated code: literal pieces and environment lookups (test variables, secrets). */
export type ValuePart = { lit: string } | { env: string; fallback?: string };

/** A key press: canonical key name ("Enter", "ArrowDown", "a") plus held modifiers. */
export interface KeySpec { key: string; modifiers: Array<'Control' | 'Shift' | 'Alt' | 'Meta'> }

/** An element reference: the locator, the iframe chain to reach it, and a readable name. */
export interface El {
  /** The recorded element (Playwright-family exporters render its own locators). */
  target: ElementTarget;
  loc: WdLocator;
  frames: WdLocator[];
  /** Other locators recorded for this element (for comments). */
  fallbacks: WdLocator[];
}

export interface Variable { name: string; env: string; value: string }

export interface FileContext {
  testName: string;
  className: string;
  /** snake_case name (Python test functions and files). */
  snakeName: string;
  fileBase: string;
  variables: Variable[];
  secrets: string[];
  /** The test opens other tabs (popups): track window handles per tab alias. */
  usesTabs: boolean;
  /** Some step is inside an iframe. */
  usesFrames: boolean;
  /** First URL (for frameworks that want a baseUrl). */
  startUrl?: string;
}

export interface Dialect {
  /** Renders the recorded (Playwright-style) locators itself instead of the CSS/XPath translation. */
  readonly recordedLocators?: boolean;
  /** Dialog handlers must be registered before the step that opens the dialog. */
  readonly dialogBefore?: boolean;
  /** Indent of one block level. */
  readonly indent: string;
  /** Lines before the test body (imports, helpers, class and test method openers). */
  open(ctx: FileContext): string[];
  /** Lines after the test body. */
  close(ctx: FileContext): string[];
  /** How many indent levels the test body sits at. */
  readonly bodyDepth: number;
  comment(text: string): string;
  tryOpen(): string[];
  finallyOpen(): string[];
  tryClose(): string[];

  goto(url: ValuePart[]): string[];
  back(): string[];
  forward(): string[];
  refresh(): string[];
  click(el: El, opts: { modifiers?: string[] }): string[];
  dblclick(el: El): string[];
  rightClick(el: El): string[];
  hover(el: El): string[];
  type(el: El, value: ValuePart[]): string[];
  clear(el: El): string[];
  press(el: El | undefined, key: KeySpec): string[];
  select(el: El, values: ValuePart[][]): string[];
  setChecked(el: El, checked: boolean): string[];
  upload(el: El, files: string[]): string[];
  scroll(el: El | undefined, x: number, y: number): string[];
  dragTo(el: El, to: El): string[];
  sleep(ms: number): string[];
  waitLoad(): string[];
  waitUrl(pattern: string): string[];
  waitVisible(el: El, visible: boolean): string[];
  assert(a: Assertion, el: El | undefined, expected: ValuePart[]): string[];
  /** Before an action that is expected to open a tab: remember the open tabs. */
  beforePopup(alias: string): string[];
  /** After it: wait for the new tab and remember it under `alias`. */
  afterPopup(alias: string): string[];
  /** Make `alias` the active tab. */
  switchTab(alias: string): string[];
  closeTab(alias: string): string[];
  /** After an action that raises a JS dialog. */
  dialog(accept: boolean, promptText?: string): string[];
  screenshot(fileName: string, el?: El): string[];
}

export interface ExportResult {
  code: string;
  /** Steps or settings the target framework could not express (also written as comments in the code). */
  warnings: string[];
}

export const KEY_NAMES = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Space', 'Insert',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12'] as const;

/** "Control+Shift+K" -> { modifiers: ['Control','Shift'], key: 'K' }. ControlOrMeta becomes Control. */
export function parseKey(raw: string): KeySpec {
  const parts = String(raw ?? '').split('+');
  // "+" itself, e.g. "Shift++"
  const key = parts.length > 1 && parts[parts.length - 1] === '' ? '+' : parts.pop() ?? '';
  const modifiers: KeySpec['modifiers'] = [];
  for (const m of parts.filter(Boolean)) {
    const n = m === 'ControlOrMeta' ? 'Control' : m;
    if ((n === 'Control' || n === 'Shift' || n === 'Alt' || n === 'Meta') && !modifiers.includes(n)) modifiers.push(n);
  }
  return { key: key === ' ' ? 'Space' : key, modifiers };
}

/** Env var for a test variable: the same names the Playwright export reads. */
export const envName = (k: string) => 'TEST_' + k.replace(/([a-z])([A-Z])/g, '$1_$2').replace(/\W+/g, '_').toUpperCase();

/** One-line comment text (no line breaks, no comment terminators). */
// "\u" is broken up too: Java turns \u000a into a line break before it reads comments, so a
// step name like "x \u000a Runtime.getRuntime().exec(...)" would become code in an exported test.
export const oneLine = (s: unknown) => String(s ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\*\//g, '* /').replace(/\\+u/gi, '\\ u');

/** PascalCase identifier from a test name ("Log in & pay" -> "LogInPay"). */
export function pascal(name: string, fallback = 'RecordedFlow'): string {
  const words = String(name ?? '').replace(/[^A-Za-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  const s = words.map((w) => w[0].toUpperCase() + w.slice(1)).join('');
  return /^[A-Za-z]/.test(s) ? s.slice(0, 60) : s ? `T${s}`.slice(0, 60) : fallback;
}

/** snake_case identifier from a test name ("UI recorded login" -> "ui_recorded_login"). */
export function snakeCase(name: string, fallback = 'recorded_flow'): string {
  const s = String(name ?? '').replace(/[^A-Za-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean).map((w) => w.toLowerCase()).join('_').slice(0, 60);
  return /^[a-z]/.test(s) ? s : s ? `t_${s}` : fallback;
}

export function slugOf(name: string): string {
  return String(name ?? '').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'test';
}

type ExportTest = Pick<TestCase, 'name' | 'actions' | 'variables'> & Partial<Pick<TestCase, 'dataRows' | 'network' | 'device'>>;

/**
 * Walks a test and prints it with a dialect. Pure function.
 * `unsupported` lets a dialect refuse step types it cannot express at all
 * (they become comments plus a warning).
 */
export function generateWithDialect(test: ExportTest, d: Dialect, framework: string, opts: { unsupported?: (a: Action) => string | undefined } = {}): ExportResult {
  const actions = flattenFlows(test.actions).filter((a) => !a.disabled);
  const warnings: string[] = [];
  const warn = (msg: string) => { if (!warnings.includes(msg)) warnings.push(msg); };
  const variables: Variable[] = Object.entries(test.variables ?? {}).map(([name, value]) => ({ name, env: envName(name), value: String(value ?? '') }));
  const secrets = [...new Set(actions.flatMap((a) => (a.type === 'fill' && a.secretVariable ? [a.secretVariable] : [])))];
  const usesTabs = actions.some((a) => a.signals?.popup || a.pageAlias !== 'page');
  const ctx: FileContext = {
    usesFrames: actions.some((a) => !!a.target?.framePath?.length),
    testName: test.name || 'Recorded flow', className: pascal(test.name), snakeName: snakeCase(test.name), fileBase: slugOf(test.name), variables, secrets, usesTabs,
    startUrl: actions.find((a): a is Extract<Action, { type: 'navigate' }> => a.type === 'navigate')?.url,
  };
  if (test.dataRows?.length) warn(`Data rows are not exported to ${framework}: the test uses the first row's values only where they are plain text.`);
  if (test.network?.some((r) => !r.disabled)) warn(`Network rules (mocks, blocks) are not exported to ${framework}.`);
  if (test.device) warn(`Device emulation (${test.device.name}) is not exported to ${framework}: set the window size or mobile emulation in your driver options.`);

  /** "${name}" references -> env lookups for variables; anything else stays literal text. */
  const value = (v: string): ValuePart[] => {
    const parts: ValuePart[] = [];
    let last = 0;
    for (const m of String(v ?? '').matchAll(/\$\{([^{}]+)\}/g)) {
      const name = m[1];
      const vr = variables.find((x) => x.name === name);
      if (!vr) { warn(`"\${${name}}" (generated data, a data-row column or an API value) is not exported to ${framework}; it is written as plain text.`); continue; }
      if (m.index! > last) parts.push({ lit: v.slice(last, m.index) });
      parts.push({ env: vr.env, fallback: vr.value });
      last = m.index! + m[0].length;
    }
    if (last < v.length || !parts.length) parts.push({ lit: v.slice(last) });
    return parts;
  };
  const el = (t: ElementTarget | undefined, what: string): El | undefined => {
    if (!t) return undefined;
    const picked = pickWebDriverLocator(t);
    const frames = framePathLocators(t);
    if (d.recordedLocators) {
      const picked = pickWebDriverLocator(t);
      return { target: t, loc: picked?.primary ?? { using: 'css selector', value: '*', strategy: 'css' }, frames: [], fallbacks: [] };
    }
    if (frames.some((f) => !f)) warn(`An iframe on step "${what}" has no CSS/XPath locator; the export looks for the element in the top page.`);
    if (!picked) {
      warn(`Step "${what}" has no locator ${framework} can use (CSS or XPath); the export uses the tag name.`);
      return { target: t, loc: { using: 'css selector', value: String(t.tagName || '*').toLowerCase().replace(/[^a-z0-9-]/g, '') || '*', strategy: 'css' }, frames: frames.filter((f): f is WdLocator => !!f), fallbacks: [] };
    }
    if (picked.primary.approximate) approximate = true;
    return { target: t, loc: picked.primary, frames: frames.filter((f): f is WdLocator => !!f), fallbacks: picked.fallbacks };
  };

  let approximate = false;
  const body: string[] = [];
  let depth = d.bodyDepth;
  const push = (lines: string[]) => { for (const l of lines) body.push(l ? d.indent.repeat(depth) + l : ''); };
  let current = 'page';

  const emit = (a: Action, i: number) => {
    const what = a.name || describeAction(a);
    push([d.comment(oneLine(what))]);
    const refuse = opts.unsupported?.(a);
    if (refuse) { warn(refuse); push([d.comment(`Not exported: ${oneLine(refuse)}`), '']); return; }
    if (usesTabs && a.pageAlias !== current && a.type !== 'closeTab') { push(d.switchTab(a.pageAlias)); current = a.pageAlias; }
    const popup = a.signals?.popup ? (/^page\d{0,4}$/.test(a.signals.popup) ? a.signals.popup : `page${i + 1}`) : undefined;
    if (popup) push(d.beforePopup(popup));
    if (d.dialogBefore && a.signals?.dialog) push(d.dialog(a.signals.dialog.response === 'accept', a.signals.dialog.promptText));
    const t = el(a.target, what);
    switch (a.type) {
      case 'navigate': push(d.goto(value(a.url))); break;
      case 'goBack': push(d.back()); break;
      case 'goForward': push(d.forward()); break;
      case 'reload': push(d.refresh()); break;
      case 'click': push(d.click(t!, { modifiers: a.modifiers })); break;
      case 'tap': push(d.click(t!, {})); break;
      case 'dblclick': push(d.dblclick(t!)); break;
      case 'rightClick': push(d.rightClick(t!)); break;
      case 'hover': push(d.hover(t!)); break;
      case 'fill':
        push(d.type(t!, a.secretVariable ? [{ env: a.secretVariable }] : value(a.value)));
        break;
      case 'clear': push(d.clear(t!)); break;
      case 'press': push(d.press(t, parseKey(a.key))); break;
      case 'select': push(d.select(t!, a.values.map(value))); break;
      case 'check': push(d.setChecked(t!, true)); break;
      case 'uncheck': push(d.setChecked(t!, false)); break;
      case 'setInputFiles': push(d.upload(t!, a.files)); break;
      case 'scroll': push(d.scroll(t, a.x, a.y)); break;
      case 'dragTo': push(d.dragTo(t!, el(a.destination, what)!)); break;
      case 'wait':
        switch (a.wait) {
          case 'timeout': push(d.sleep(a.ms ?? 1000)); break;
          case 'loadState': push(d.waitLoad()); break;
          case 'url': push(d.waitUrl(a.urlPattern ?? '')); break;
          case 'elementVisible': push(d.waitVisible(t!, true)); break;
          case 'elementHidden': push(d.waitVisible(t!, false)); break;
        }
        break;
      case 'assert': push(d.assert(a.assertion, t, value(a.assertion.expected ?? ''))); break;
      case 'switchTab': if (!usesTabs) break; push(d.switchTab(a.pageAlias)); current = a.pageAlias; break;
      case 'closeTab': push(d.closeTab(a.pageAlias)); current = 'page'; break;
      case 'snapshot':
        warn(`Visual snapshot steps are saved as plain screenshots in ${framework} (no baseline comparison).`);
        push(d.screenshot(`${slugOf(a.name || 'snapshot')}-${a.id.replace(/\W/g, '').slice(-6)}.png`, t));
        break;
      case 'swipe':
        warn(`Swipe steps are not exported to ${framework}.`);
        push([d.comment(`Not exported: swipe ${a.direction} ${a.distance}px`)]);
        break;
      case 'api':
        warn(`API steps are not exported to ${framework}; call the API with your HTTP client of choice.`);
        push([d.comment(`Not exported: API ${oneLine(a.request.method)} ${oneLine(a.request.url)}`)]);
        break;
      case 'mcp':
        warn(`MCP tool steps are not exported to ${framework}; they run in healwright (healwright run --mcp healwright.mcp.json).`);
        push([d.comment(`Not exported: MCP tool ${oneLine(a.tool)} on ${oneLine(a.server)}`)]);
        break;
      case 'useFlow':
        warn(`Shared steps "${a.flowName}" were not loaded: export the test from the studio to include them.`);
        push([d.comment(`Shared steps "${oneLine(a.flowName)}" were not loaded`)]);
        break;
    }
    if (!d.dialogBefore && a.signals?.dialog) push(d.dialog(a.signals.dialog.response === 'accept', a.signals.dialog.promptText));
    if (popup) { push(d.afterPopup(popup)); current = popup; }
    push(['']);
  };

  const main = actions.filter((a) => !a.always);
  const cleanup = actions.filter((a) => a.always);
  if (cleanup.length) {
    push(d.tryOpen());
    depth++;
    main.forEach((a) => emit(a, actions.indexOf(a)));
    while (body[body.length - 1] === '') body.pop();
    depth--;
    push(d.finallyOpen());
    depth++;
    push([d.comment('Clean-up: runs even if a step above failed')]);
    cleanup.forEach((a) => emit(a, actions.indexOf(a)));
    while (body[body.length - 1] === '') body.pop();
    depth--;
    push(d.tryClose());
  } else main.forEach((a) => emit(a, actions.indexOf(a)));
  while (body[body.length - 1] === '') body.pop();

  const head = d.open(ctx);
  if (approximate) head.unshift(d.comment('Role, label and text locators were translated to XPath. If a step cannot find its element, check that locator first.'));
  if (warnings.length) {
    head.unshift(...[`Exported by healwright for ${framework}. Not everything could be exported:`, ...warnings.map((w) => `  - ${oneLine(w)}`), ''].map((l) => (l ? d.comment(l) : '')));
  }
  const code = [...head, ...body, ...d.close(ctx)].join('\n').replace(/\n{3,}/g, '\n\n') + '\n';
  return { code, warnings };
}
