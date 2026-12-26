import path from 'node:path';
import { describeAction, type Action, type ElementTarget, type NetworkRule, type TestCase, type UseFlowAction } from '../../model/actions.js';
import { fillParams, MAX_FLOW_DEPTH, type FlowLookup } from '../../flows/resolve.js';
import { isGenerator } from '../../data/generators.js';
import { deviceContextOptions } from '../../mobile/devices.js';
import { sessionCapabilities } from '../../mobile/appium.js';
import { pickWebDriverLocator } from '../webdriver-locators.js';
import { cleanLabel, nameElement, pageName, words } from './words.js';
import { featureCell, featureText, title } from './gherkin.js';
import type { Arg, FeatureFile, Op, Part, ProjectElement, ProjectFramework, ProjectLayout, ProjectPlan, ProjectWarning, Scenario, ScenarioStep, StepDef, StepKind } from './types.js';

/** Window size of the helpers when a test does not say otherwise. */
export const DEFAULT_WINDOW = { width: 1280, height: 800 };
/** Default wait of the helpers, in ms. */
const DEFAULT_TIMEOUT = 10_000;
const PLACEHOLDER = /\$\{([^{}]+)\}/g;

/** One recorded action as a sentence plus the helper calls behind it. */
interface Piece {
  kind: StepKind;
  parts: Part[];
  /** Values of the sentence's parameters. */
  values: Record<string, string | number>;
  ops: Op[];
  timeoutMs?: number;
  table?: string[][];
}

interface Usage { def: number; values: Piece['values']; kind: StepKind; table?: string[][]; comments: string[] }
interface DraftScenario extends Omit<Scenario, 'steps'> { steps: Usage[]; trailing: string[]; feature: string }

const ui = (fn: string, ...args: Arg[]): Op => ({ on: 'ui', fn, args });
const T = (name: string): Arg => ({ param: name });

export interface PlanInput {
  tests: TestCase[];
  /** Shared steps by id; without it, the steps embedded in the test are used. */
  flows?: FlowLookup;
  framework: ProjectFramework;
  layout: ProjectLayout;
  /** Name for the single feature file. */
  projectName: string;
}

export function planProject(input: PlanInput): ProjectPlan {
  return new Planner(input).run();
}

class Planner {
  private elements: Array<ProjectElement & { pages: Set<string>; base: string; uses: number }> = [];
  private elementIds = new Map<string, Array<{ id: number; css: string }>>();
  private defs: Array<StepDef & { timeoutMs?: number; core: Op[]; optional: boolean }> = [];
  private defIds = new Map<string, number>();
  private warnings: ProjectWarning[] = [];
  private secrets = new Set<string>();
  private uploads = new Map<string, { name: string; source?: string }>();
  private apps = new Map<string, { name: string; capabilities: Record<string, unknown> }>();
  private baseUrl?: string;
  private uses = { api: false };
  // While one test is planned:
  private test!: TestCase;
  private url = '';
  private tab = 1;
  private gaps = false;

  constructor(private input: PlanInput) {}

  run(): ProjectPlan {
    const { tests, framework, layout } = this.input;
    const usable = tests.filter((t) => {
      if (t.kind === 'flow') return false; // shared steps come in through the tests that use them
      const native = t.platform === 'android' || t.platform === 'ios';
      const no = t.platform === 'windows' ? 'Windows desktop tests cannot go into a code project yet. Use the Code tab for a WebdriverIO script.'
        : native && framework !== 'appium' ? `This is ${t.platform === 'ios' ? 'an iOS' : 'an Android'} app test. Choose Appium to export it.`
          : !(t.actions ?? []).some((a) => !a.disabled) ? 'The test has no steps.' : '';
      if (no) this.warnings.push({ test: t.name, message: `Not exported. ${no}`, gap: true });
      return !no;
    });
    this.baseUrl = this.findBaseUrl(usable);
    const drafts = usable.map((t) => this.scenario(t));
    this.finishElements();
    const texts = this.finishDefs();
    return this.assemble(drafts, texts, layout, tests.length);
  }

  // -------------------------------------------------------------- addresses

  /** The site most tests open: written once in settings.env, so the project can run against staging too. */
  private findBaseUrl(tests: TestCase[]): string | undefined {
    const count = new Map<string, number>();
    const visit = (actions: Action[]) => {
      for (const a of actions) {
        if (a.type === 'useFlow') visit((this.input.flows?.(a.flowId)?.actions ?? a.steps ?? []));
        if (a.type !== 'navigate') continue;
        const o = /^(https?:\/\/[^/?#${}\s]+)(?=[/?#]|$)/i.exec(a.url)?.[1];
        if (o) count.set(o, (count.get(o) ?? 0) + 1);
      }
    };
    for (const t of tests) if (!t.platform || t.platform === 'web') visit(t.actions);
    return [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
  }

  /** "https://shop.example.com/login" -> "/login" when it is the project's site. */
  private address(url: string): string {
    const b = this.baseUrl;
    if (!b || !url.startsWith(b)) return url;
    const rest = url.slice(b.length);
    return rest === '' ? '/' : rest[0] === '/' ? rest : /^[?#]/.test(rest) ? `/${rest}` : url;
  }

  // --------------------------------------------------------------- elements

  private element(t: ElementTarget): { el: number } {
    const platform = this.test.platform === 'android' || this.test.platform === 'ios' ? this.test.platform : 'web';
    const s = t.selectors[0];
    // Same locator = same element, whichever test or page it was recorded on.
    const strip = (x: typeof s | undefined): unknown => (x ? [x.strategy, x.value, x.options?.name, x.options?.exact, x.options?.hasText, x.options?.nth, strip(x.parent)] : null);
    const key = JSON.stringify([platform, s ? strip(s) : String(t.tagName).toLowerCase(), (t.framePath ?? []).map((f) => (f.selectors[0] ? strip(f.selectors[0]) : f.name)), !!t.inShadowDom]);
    const page = platform !== 'web' ? 'App' : pageName(this.url);
    // "Password" on two pages is one element only when CSS or XPath finds both the same way.
    const css = platform === 'web' ? JSON.stringify(pickWebDriverLocator(t)?.primary ?? null) : '';
    const known = this.elementIds.get(key) ?? [];
    let id = known.find((x) => x.css === css || this.elements[x.id].pages.has(page))?.id;
    if (id === undefined) {
      const n = nameElement(t);
      id = this.elements.length;
      this.elementIds.set(key, [...known, { id, css }]);
      this.elements.push({ id, target: t, platform, phrase: n.phrase, base: n.phrase, words: n.words, page, pages: new Set(), uses: 0 });
    }
    this.elements[id].pages.add(page);
    this.elements[id].uses++;
    return { el: id };
  }

  private finishElements() {
    for (const e of this.elements) e.page = e.pages.size > 1 ? 'Shared' : [...e.pages][0];
    // The same words for two elements: say which page, then number what is left.
    const dup = () => {
      const by = new Map<string, typeof this.elements>();
      for (const e of this.elements) { const k = e.phrase.toLowerCase(); by.set(k, [...(by.get(k) ?? []), e]); }
      return [...by.values()].filter((g) => g.length > 1);
    };
    for (const g of dup()) if (new Set(g.map((e) => e.page)).size > 1) for (const e of g) if (e.page !== 'Shared') {
      e.phrase = `${e.base} on the ${e.page} page`;
      if (this.input.layout === 'single') e.words = [...words(e.page), ...e.words]; // all elements share one file
    }
    for (let round = 0; round < 5; round++) {
      const again = dup();
      if (!again.length) break;
      for (const g of again) g.forEach((e, i) => { if (i) { e.phrase = `${e.phrase} (number ${i + 1})`; e.words = [...e.words, String(i + 1)]; } });
    }
  }

  // ------------------------------------------------------- step definitions

  private use(p: Piece, optional = false): Usage {
    // Definitions are shared by every test that says the same thing.
    const key = JSON.stringify([p.parts, p.ops, optional]);
    let id = this.defIds.get(key);
    if (id === undefined) {
      id = this.defs.length;
      this.defIds.set(key, id);
      this.defs.push({ id, kind: p.kind, parts: p.parts, ops: p.ops, core: p.ops, optional, file: 'Common', ...(p.table ? { table: true } : {}) });
    }
    const d = this.defs[id];
    if (p.timeoutMs && p.timeoutMs > DEFAULT_TIMEOUT) d.timeoutMs = Math.max(d.timeoutMs ?? 0, p.timeoutMs);
    return { def: id, values: p.values, kind: p.kind, table: p.table, comments: [] };
  }

  /** Final sentences, wrapped calls and the file each definition goes to. */
  private finishDefs(): Part[][] {
    const seen = new Map<string, number>();
    return this.defs.map((d) => {
      d.ops = d.optional ? [{ on: 'ui', fn: 'optionally', args: [], body: d.core }] : d.core;
      if (d.timeoutMs) d.ops = [{ on: 'ui', fn: 'withTimeout', args: [{ int: d.timeoutMs }], body: d.ops }];
      const first = this.firstElement(d.core);
      d.file = this.input.layout === 'single' ? 'All' : d.parts[0] === 'I do the ' || d.parts[0] === 'the clean-up of ' ? 'Shared' : first !== undefined ? this.elements[first].page : 'Common';
      let parts: Part[] = d.parts.map((p) => (typeof p === 'object' && 'el' in p ? this.elements[p.el].phrase : p));
      if (d.optional) parts = [...parts, ', if it is there'];
      parts = merge(parts);
      const k = JSON.stringify(parts).toLowerCase();
      const n = (seen.get(k) ?? 0) + 1;
      seen.set(k, n);
      // Two things that read the same (the same shared steps with other content): number the later one.
      if (n > 1) parts = merge([...parts, `, version ${n}`]);
      d.parts = parts;
      return parts;
    });
  }

  private firstElement(ops: Op[]): number | undefined {
    for (const o of ops) {
      for (const a of o.args) if ('el' in a) return a.el;
      const inner = o.body && this.firstElement(o.body);
      if (inner !== undefined) return inner;
    }
    return undefined;
  }

  // --------------------------------------------------------------- one test

  private warn(message: string, gap = false) {
    if (gap) this.gaps = true;
    if (!this.warnings.some((w) => w.test === this.test.name && w.message === message)) this.warnings.push({ test: this.test.name, message, ...(gap ? { gap } : {}) });
  }

  private scenario(t: TestCase): DraftScenario {
    this.test = t;
    this.url = t.startUrl ?? '';
    this.tab = 1;
    this.gaps = false;
    const fw = this.input.framework;
    const native = t.platform === 'android' || t.platform === 'ios';
    const steps: Usage[] = [];
    let pending: string[] = [];
    const add = (p: Piece, optional = false) => { const u = this.use(p, optional); u.comments = pending; pending = []; if (u.kind === 'given' && steps.some((s) => s.kind !== 'given')) u.kind = 'when'; steps.push(u); };

    // Settings first: app, device, window, network.
    if (native) {
      const caps = sessionCapabilities(t);
      const key = JSON.stringify(caps);
      if (!this.apps.has(key)) {
        const base = words(String(t.app?.capabilities?.appPackage ?? t.app?.capabilities?.['appium:appPackage'] ?? t.app?.capabilities?.bundleId ?? t.app?.capabilities?.['appium:bundleId'] ?? 'app').split('.').slice(-1)[0]).join('-') || 'app';
        let name = `${base}-${t.platform}`;
        for (let n = 2; [...this.apps.values()].some((a) => a.name === name); n++) name = `${base}-${t.platform}-${n}`;
        this.apps.set(key, { name, capabilities: caps });
      }
      const name = this.apps.get(key)!.name;
      add({ kind: 'given', parts: ['the app ', { text: 'app' }, ' is open'], values: { app: name }, ops: [ui('openApp', T('app'))] });
    } else if (t.device) {
      if (fw === 'appium') this.warn(`The emulated ${t.device.name} is not set: with Appium the test runs on whatever phone you connect.`);
      else {
        try {
          const d = deviceContextOptions(t.device);
          const label = `${cleanLabel(t.device.name)}${t.device.landscape ? ' in landscape' : ''}`;
          add({ kind: 'given', parts: [`the browser acts as a "${label}"`], values: {}, ops: [ui('useDevice', { int: d.viewport!.width }, { int: d.viewport!.height }, { int: d.deviceScaleFactor ?? 1 }, { raw: d.userAgent ?? '' })] });
        } catch (e) { this.warn((e as Error).message, true); }
      }
    } else if (fw !== 'appium' && t.viewport && (t.viewport.width !== DEFAULT_WINDOW.width || t.viewport.height !== DEFAULT_WINDOW.height)) {
      add({ kind: 'given', parts: ['the window is ', { int: 'width' }, ' by ', { int: 'height' }, ' pixels'], values: { width: Math.trunc(t.viewport.width), height: Math.trunc(t.viewport.height) }, ops: [ui('setWindow', { num: 'width' }, { num: 'height' })] });
    }
    const watched = this.network(t, add);

    // Test data used by the steps, as a table people can read and change.
    const text = this.allText(t);
    const refs = new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]));
    const columns = t.dataRows?.length ? [...new Set(t.dataRows.flatMap((r) => Object.keys(r)))].filter((c) => refs.has(c)) : [];
    const vars = { ...this.flowVariables(t), ...t.variables };
    const table = [
      ...Object.keys(vars).filter((k) => refs.has(k) && !columns.includes(k)).map((k) => [k, featureCell(String(vars[k] ?? ''))]),
      ...columns.map((c) => [c, `<${c}>`]),
    ];
    if (table.length) add({ kind: 'given', parts: ['the test data'], values: {}, ops: [{ on: 'data', fn: 'fromTable', args: [] }], table });
    const known = new Set([...table.map((r) => r[0]), ...this.savedNames(t.actions)]);
    for (const r of refs) {
      const m = /^secret\.(\w+)$/.exec(r);
      if (m) this.secrets.add(m[1]);
      else if (!known.has(r) && !isGenerator(r)) this.warn(`"\${${r}}" has no value in this test, so it is typed as it is.`);
    }

    // Clean-up steps are planned up front, so they run even when a step fails.
    const active = t.actions.filter((a) => !a.disabled);
    const cleanup = active.filter((a) => a.always);
    if (cleanup.length) {
      const before = { url: this.url, tab: this.tab };
      const ops: Op[] = active.some((a) => a.signals?.popup) ? [ui('switchToTab', { int: 1 })] : [];
      for (const a of cleanup) { const lost: string[] = []; for (const p of this.pieces(a, lost)) ops.push(...literal(p)); }
      Object.assign(this, before);
      if (ops.length) add({ kind: 'given', parts: ['the clean-up of ', `"${cleanLabel(t.name, 60)}"`, ' runs at the end, even after a failure'], values: {}, ops: [{ on: 'ui', fn: 'atTheEnd', args: [], body: ops }] });
    }
    for (const a of active.filter((x) => !x.always)) {
      const lost: string[] = [];
      const pieces = this.pieces(a, lost);
      pending.push(...lost);
      for (const p of pieces) add(p, !!a.optional && p.ops.some((o) => o.on !== 'data'));
    }
    for (const r of watched) add({ kind: 'then', parts: ['a request to ', { text: 'address' }, ' was made'], values: { address: r }, ops: [ui('checkRequested', T('address'))] });
    if (t.exceptions?.some((r) => (r as { enabled?: boolean }).enabled !== false) || active.some((a) => a.onError?.length)) this.warn('Exception rules (retry, continue on error) stay in healwright: the exported steps fail on the first error that waiting does not solve.');

    const tags = [
      ...(this.gaps ? ['needs-work'] : []),
      ...(t.quarantine ? ['quarantine'] : []),
      ...(t.plan ? [t.plan.type, t.plan.priority] : []),
    ].map((x) => words(String(x)).join('-')).filter(Boolean);
    return {
      testId: t.id, name: title(t.name) || 'Recorded flow', tags: [...new Set(tags)], comments: [], steps, trailing: pending, feature: '',
      ...(columns.length ? { examples: { columns, rows: t.dataRows!.map((r) => columns.map((c) => featureCell(String(r[c] ?? vars[c] ?? '')))) } } : {}),
    };
  }

  private network(t: TestCase, add: (p: Piece) => void): string[] {
    const rules = (t.network ?? []).filter((r) => !r.disabled);
    if (!rules.length) return [];
    if (this.input.framework !== 'playwright') {
      this.warn(`Network rules (${rules.map((r) => `${r.action} ${r.url}`).join(', ').slice(0, 200)}) are not exported: ${this.input.framework === 'selenium' ? 'Selenium' : 'Appium'} cannot change network traffic. Playwright can.`, true);
      return [];
    }
    const watched: string[] = [];
    for (const r of rules) {
      const what = (r.method ? `${r.method} requests` : 'requests');
      const method: Arg = { raw: r.method ?? '' };
      const parts = (tail: string): Part[] => [`${what} to `, { text: 'address' }, tail];
      const base = { kind: 'given' as const, values: { address: r.url } as Piece['values'] };
      const answer = (x: NetworkRule) => ({ ...base, parts: [...parts(' are answered with status '), { int: 'status' }, ...(x.body ? [` and "${cleanLabel(x.note || 'a prepared answer')}"`] : [])] as Part[], values: { ...base.values, status: x.status ?? (x.action === 'fail' ? 500 : 200) }, ops: [ui('answerRequests', T('address'), method, { num: 'status' }, { raw: x.contentType ?? 'text/plain' }, { raw: x.body ?? '' })] });
      if (r.action === 'block') add({ ...base, parts: parts(' are blocked'), ops: [ui('blockRequests', T('address'), method)] });
      else if (r.action === 'mock' || r.action === 'fail') add(answer(r));
      else if (r.action === 'delay') add({ ...base, parts: [...parts(' take '), { int: 'delay' }, ' milliseconds longer'], values: { ...base.values, delay: r.delayMs ?? 2000 }, ops: [ui('delayRequests', T('address'), method, { num: 'delay' })] });
      else add({ ...base, parts: parts(' are watched'), ops: [ui('watchRequests', T('address'), method)] });
      if (r.expectCalled) watched.push(r.url);
    }
    return watched;
  }

  /** Everything in the test that may hold ${names}. */
  private allText(t: TestCase): string {
    const strip = (actions: Action[], depth = 0): unknown[] => actions.filter((a) => !a.disabled).map((a) => {
      const { target: _t, metadata: _m, signals, name: _n, ...rest } = a as Action & { destination?: unknown };
      delete (rest as { destination?: unknown }).destination;
      if (a.type !== 'useFlow') return [rest, signals?.dialog?.promptText];
      const flow = depth < MAX_FLOW_DEPTH ? this.input.flows?.(a.flowId) : undefined;
      const { steps, ...use } = rest as UseFlowAction;
      return [use, strip(flow ? fillParams(flow.actions, a.params) : steps ?? [], depth + 1)];
    });
    return JSON.stringify(strip(t.actions));
  }

  private flowVariables(t: TestCase): Record<string, string> {
    const out: Record<string, string> = {};
    const visit = (actions: Action[], depth: number) => {
      for (const a of actions) {
        if (a.type !== 'useFlow' || a.disabled || depth > MAX_FLOW_DEPTH) continue;
        const f = this.input.flows?.(a.flowId);
        for (const [k, v] of Object.entries(f?.variables ?? {})) if (!(k in out)) out[k] = v;
        visit(f?.actions ?? a.steps ?? [], depth + 1);
      }
    };
    visit(t.actions, 0);
    return out;
  }

  private savedNames(actions: Action[]): string[] {
    return actions.flatMap((a) => (a.type === 'api' ? (a.extract ?? []).map((x) => x.variable) : a.type === 'useFlow' ? this.savedNames(this.input.flows?.(a.flowId)?.actions ?? a.steps ?? []) : []));
  }

  // ------------------------------------------------------------ one action

  /** `lost` collects notes about what could not be exported; they become comments in the feature file. */
  private pieces(a: Action, lost: string[], depth = 0): Piece[] {
    const out: Piece[] = [];
    const native = this.test.platform === 'android' || this.test.platform === 'ios';
    const fw = this.input.framework;
    if (a.metadata?.url && !native) this.url = a.metadata.url;
    const push = (kind: StepKind, parts: Part[], ops: Op[], values: Piece['values'] = {}) => { out.push({ kind, parts, values, ops, timeoutMs: a.timeoutMs }); };
    const skip = (what: string, gap = true) => { this.warn(what, gap); lost.push(`Not exported: ${title(a.name || describeAction(a), 160)}`); };

    if (a.type === 'useFlow') return this.flow(a, lost, depth);

    const alias = tabNumber(a.pageAlias);
    if (alias !== this.tab && a.type !== 'closeTab' && !native) {
      push('when', ['I switch to tab ', { int: 'tab' }], [ui('switchToTab', { num: 'tab' })], { tab: alias });
      this.tab = alias;
      if (a.type === 'switchTab') return out;
    }
    const dlg = a.signals?.dialog;
    if (dlg) {
      if (dlg.response !== 'accept') push('when', ['I will dismiss the next dialog'], [ui('dismissNextDialog')]);
      else if (dlg.promptText !== undefined) push('when', ['I will answer the next dialog with ', { text: 'answer' }], [ui('answerNextDialog', T('answer'))], { answer: dlg.promptText });
      else push('when', ['I will accept the next dialog'], [ui('acceptNextDialog')]);
    }
    const E = a.target ? this.element(a.target) : undefined;
    const e = E as { el: number };
    if (!E && ['click', 'dblclick', 'rightClick', 'hover', 'fill', 'clear', 'select', 'check', 'uncheck', 'setInputFiles', 'dragTo', 'tap'].includes(a.type)) { skip(`"${title(a.name || a.type)}" has no element.`); return out; }

    switch (a.type) {
      case 'navigate': push('given', ['I open ', { text: 'address' }], [ui('open', T('address'))], { address: this.address(a.url) }); this.url = a.url; break;
      case 'goBack': push('when', ['I go back'], [ui('goBack')]); break;
      case 'goForward': if (native) skip('Going forward does not exist in an app.'); else push('when', ['I go forward'], [ui('goForward')]); break;
      case 'reload': if (native) skip('Reloading does not exist in an app.'); else push('when', ['I reload the page'], [ui('reload')]); break;
      case 'click': {
        const m = (a.modifiers ?? []).filter((x) => ['Alt', 'Control', 'Meta', 'Shift'].includes(x));
        if (m.length && !native) push('when', ['I click ', e, ` while holding ${m.join(' and ')}`], [ui('clickHolding', e, { list: m })]);
        else push('when', [native ? 'I tap ' : 'I click ', e], [ui('click', e)]);
        break;
      }
      case 'tap': push('when', ['I tap ', e], [ui(native ? 'click' : 'tap', e)]); break;
      case 'dblclick': push('when', ['I double-click ', e], [ui('doubleClick', e)]); break;
      case 'rightClick': push('when', [native ? 'I press and hold ' : 'I right-click ', e], [ui('rightClick', e)]); break;
      case 'hover': push('when', [native ? 'I press and hold ' : 'I hover over ', e], [ui(native ? 'rightClick' : 'hover', e)]); break;
      case 'fill':
        if (a.secretVariable) {
          this.secrets.add(a.secretVariable);
          push('when', ['I enter the secret ', { text: 'secret' }, ' into ', e], [ui('fill', e, { secret: { param: 'secret' } })], { secret: a.secretVariable });
        } else push('when', ['I enter ', { text: 'text' }, ' into ', e], [ui('fill', e, T('text'))], { text: a.value ?? '' });
        break;
      case 'clear': push('when', ['I clear ', e], [ui('clear', e)]); break;
      case 'press':
        if (E) push('when', ['I press ', { text: 'key' }, ' in ', e], [ui('pressIn', e, T('key'))], { key: a.key });
        else push('when', ['I press ', { text: 'key' }], [ui('press', T('key'))], { key: a.key });
        break;
      case 'select': {
        if (native) { skip('Dropdown steps are for web pages.'); break; }
        const v = a.labels?.length === a.values.length && a.labels.every((l) => l.trim()) ? a.labels : a.values;
        if (v.length === 1) push('when', ['I choose ', { text: 'option' }, ' in ', e], [ui('choose', e, T('option'))], { option: v[0] });
        else push('when', [`I choose ${v.map((x) => `"${cleanLabel(x)}"`).join(' and ') || 'nothing'} in `, e], [ui('chooseAll', e, { list: v })]);
        break;
      }
      case 'check': push('when', ['I tick ', e], [ui('tick', e)]); break;
      case 'uncheck': push('when', ['I untick ', e], [ui('untick', e)]); break;
      case 'setInputFiles': {
        if (native) { skip('Upload steps are for web pages.'); break; }
        const names = a.files.map((f, i) => this.upload(f, a.filePaths?.[i]));
        if (names.length === 1) push('when', ['I attach the file ', { text: 'file' }, ' to ', e], [ui('attach', e, T('file'))], { file: names[0] });
        else push('when', [`I attach ${names.map((n) => `"${cleanLabel(n)}"`).join(' and ') || 'no file'} to `, e], [ui('attachAll', e, { list: names })]);
        break;
      }
      case 'scroll': {
        const values = { x: Math.max(0, int(a.x)), y: Math.max(0, int(a.y)) };
        if (native) {
          const down = Math.abs(a.y) >= Math.abs(a.x);
          const dir = down ? (a.y >= 0 ? 'up' : 'down') : a.x >= 0 ? 'left' : 'right';
          const distance = Math.max(Math.abs(int(a.x)), Math.abs(int(a.y))) || 300;
          push('when', E ? [`I swipe ${dir} on `, e, ' by ', { int: 'distance' }, ' pixels'] : [`I swipe ${dir} by `, { int: 'distance' }, ' pixels'], [E ? ui('swipeOn', e, { raw: dir }, { num: 'distance' }) : ui('swipe', { raw: dir }, { num: 'distance' })], { distance });
        } else if (E) push('when', ['I scroll ', e, ' to ', { int: 'x' }, ' across and ', { int: 'y' }, ' down'], [ui('scrollInside', e, { num: 'x' }, { num: 'y' })], values);
        else push('when', ['I scroll the page to ', { int: 'x' }, ' across and ', { int: 'y' }, ' down'], [ui('scrollTo', { num: 'x' }, { num: 'y' })], values);
        break;
      }
      case 'dragTo': {
        if (native) { skip('Drag and drop between elements is not exported for apps.'); break; }
        const to = this.element(a.destination);
        push('when', ['I drag ', e, ' onto ', to], [ui('drag', e, to)]);
        break;
      }
      case 'swipe': {
        const dir = ['up', 'down', 'left', 'right'].includes(a.direction) ? a.direction : 'up';
        push('when', E ? [`I swipe ${dir} on `, e, ' by ', { int: 'distance' }, ' pixels'] : [`I swipe ${dir} by `, { int: 'distance' }, ' pixels'],
          [E ? ui('swipeOn', e, { raw: dir }, { num: 'distance' }) : ui('swipe', { raw: dir }, { num: 'distance' })], { distance: Math.max(1, int(a.distance)) });
        break;
      }
      case 'wait':
        if (a.wait === 'timeout') push('when', ['I wait ', { int: 'time' }, ' milliseconds'], [ui('pause', { num: 'time' })], { time: Math.max(0, int(a.ms ?? 1000)) });
        else if ((a.wait === 'elementVisible' || a.wait === 'elementHidden') && E) push('when', ['I wait until ', e, a.wait === 'elementVisible' ? ' is visible' : ' is gone'], [ui(a.wait === 'elementVisible' ? 'checkVisible' : 'checkHidden', e)]);
        else if (native) skip(`Waiting for ${a.wait} does not exist in an app.`);
        else if (a.wait === 'loadState') push('when', ['I wait for the page to load'], [ui('waitForPage')]);
        else if (a.wait === 'url') push('when', ['I wait for the address to match ', { text: 'pattern' }], [ui('checkAddress', { raw: 'matches' }, T('pattern'))], { pattern: a.urlPattern || '.*' });
        break;
      case 'assert': this.assertion(a, E, push, skip, native); break;
      case 'switchTab': break;
      case 'closeTab':
        if (native) break;
        push('when', ['I close tab ', { int: 'tab' }], [ui('closeTab', { num: 'tab' })], { tab: alias });
        this.tab = 1;
        break;
      case 'snapshot': {
        this.warn('Visual snapshots are saved as plain screenshots: the exported project does not compare them with an approved picture.', true);
        const name = `${words(a.name || (E ? this.elements[e.el].words.join(' ') : pageName(this.url))).join('-') || 'screenshot'}`;
        if (E) push('then', ['I take a screenshot of ', e, ' as ', { text: 'name' }], [ui('screenshotOf', e, T('name'))], { name });
        else push('then', ['I take a screenshot as ', { text: 'name' }], [ui('screenshot', T('name'))], { name });
        break;
      }
      case 'api': this.api(a, push); break;
      case 'mcp': skip(`MCP tool calls (${a.tool} on ${a.server}) run only in healwright.`); break;
    }
    if (a.signals?.popup && !native) {
      const n = tabNumber(a.signals.popup);
      push('then', ['tab ', { int: 'tab' }, ' opens'], [ui('newTab', { num: 'tab' })], { tab: n });
      this.tab = n;
    }
    if (a.signals?.download && !native) {
      if (fw === 'appium') this.warn('The check that a file was downloaded is not exported to Appium.', true);
      else push('then', ['a file is downloaded'], [ui('checkDownload')]);
    }
    return out;
  }

  private assertion(a: Extract<Action, { type: 'assert' }>, E: { el: number } | undefined, push: (k: StepKind, p: Part[], o: Op[], v?: Piece['values']) => void, skip: (w: string) => void, native: boolean) {
    const c = a.assertion;
    const no = !!c.negate;
    const exp = { expected: c.expected ?? '' };
    const how = c.regex ? (no ? 'does not match' : 'matches') : no ? 'is not' : 'is';
    if (c.kind === 'url' || c.kind === 'title') {
      if (native) { skip('Address and title checks are for web pages.'); return; }
      const what = c.kind === 'url' ? 'the address' : 'the page title';
      if (c.kind === 'url' && !c.regex) exp.expected = this.address(exp.expected);
      push('then', [`${what} ${how} `, { text: 'expected' }], [ui(c.kind === 'url' ? 'checkAddress' : 'checkTitle', { raw: how }, T('expected'))], exp);
      return;
    }
    if (!E) { skip('A check has no element.'); return; }
    switch (c.kind) {
      case 'visible': case 'hidden': {
        const seen = (c.kind === 'visible') !== no;
        push('then', [seen ? 'I see ' : 'I do not see ', E], [ui(seen ? 'checkVisible' : 'checkHidden', E)]);
        break;
      }
      case 'enabled': case 'disabled': { const on = (c.kind === 'enabled') !== no; push('then', [E, on ? ' is enabled' : ' is disabled'], [ui('checkEnabled', E, { bool: on })]); break; }
      case 'checked': push('then', [E, no ? ' is not ticked' : ' is ticked'], [ui('checkTicked', E, { bool: !no })]); break;
      case 'containsText': case 'hasText': {
        const h = c.regex ? how : c.kind === 'hasText' ? how : no ? 'does not contain' : 'contains';
        const say = c.regex ? (no ? ' does not have text matching ' : ' has text matching ') : c.kind === 'hasText' ? (no ? ' does not have the text ' : ' has the text ') : no ? ' does not contain ' : ' contains ';
        push('then', [E, say, { text: 'expected' }], [ui('checkText', E, { raw: h }, T('expected'))], exp);
        break;
      }
      case 'value': push('then', ['the value of ', E, ` ${how} `, { text: 'expected' }], [ui('checkValue', E, { raw: how }, T('expected'))], exp); break;
      case 'attribute': push('then', [`the "${cleanLabel(c.attribute)}" attribute of `, E, ` ${how} `, { text: 'expected' }], [ui('checkAttribute', E, { raw: c.attribute ?? '' }, { raw: how }, T('expected'))], exp); break;
      case 'count': push('then', [no ? 'the number of ' : 'the number of ', E, no ? ' is not ' : ' is ', { int: 'count' }], [ui('checkCount', E, { bool: !no }, { num: 'count' })], { count: Math.max(0, int(c.expected)) }); break;
      default: skip(`Unknown check "${String((c as { kind: unknown }).kind)}".`);
    }
  }

  private api(a: Extract<Action, { type: 'api' }>, push: (k: StepKind, p: Part[], o: Op[]) => void) {
    this.uses.api = true;
    const r = a.request;
    const ops: Op[] = [{ on: 'api', fn: 'send', args: [
      { raw: r.method }, { text: this.address(r.url) },
      { list: Object.entries(r.headers ?? {}).filter(([k]) => k.trim()).map(([k, v]) => `${k}: ${v}`) },
      { raw: r.bodyType ?? '' }, { text: r.body ?? '' }, { bool: r.withCookies !== false },
    ] }];
    if (!a.asserts.length) ops.push({ on: 'api', fn: 'checkOk', args: [] });
    for (const c of a.asserts) ops.push({ on: 'api', fn: 'check', args: [{ raw: c.kind }, { raw: c.path ?? '' }, { raw: c.op }, { text: c.expected ?? '' }] });
    for (const x of a.extract ?? []) ops.push({ on: 'api', fn: 'save', args: [{ raw: x.variable }, { raw: x.from }, { raw: x.path ?? '' }] });
    const where = cleanLabel(this.address(r.url).split('?')[0], 80) || '/';
    push('when', [`I send a ${r.method} request to "${where}" and check the answer`], ops);
  }

  /** An upload's name in the project's test-files folder. */
  private upload(file: string, source?: string): string {
    const base = path.basename(file.replace(/\\/g, '/')).replace(/[^\p{L}\p{N}._ -]+/gu, '_').replace(/^\.+/, '') || 'file';
    let name = base;
    for (let n = 2; ; n++) {
      const have = this.uploads.get(name.toLowerCase());
      if (!have) { this.uploads.set(name.toLowerCase(), { name, source }); return name; }
      if (have.source === source) return have.name;
      const ext = path.extname(base);
      name = `${base.slice(0, base.length - ext.length)}-${n}${ext}`;
    }
  }

  // ----------------------------------------------------------- shared steps

  /** Shared steps ("Log in") become one sentence whose definition does all of them. */
  private flow(a: UseFlowAction, lost: string[], depth: number): Piece[] {
    const flow = depth < MAX_FLOW_DEPTH ? this.input.flows?.(a.flowId) : undefined;
    const name = cleanLabel(flow?.name ?? a.flowName) || 'shared';
    if (!flow && !a.steps) {
      this.warn(`Shared steps "${name}" were not found, so they are left out.`, true);
      lost.push(`Not exported: shared steps "${title(name)}"`);
      return [];
    }
    const given = Object.entries(a.params ?? {});
    let steps = flow ? flow.actions : a.steps!;
    const inElements = (k: string) => JSON.stringify(walkTargets(steps)).includes(`\${${k}}`);
    const params = flow ? given.filter(([k]) => /^\w+$/.test(k) && !inElements(k) && JSON.stringify(steps).includes(`\${${k}}`)) : [];
    const baked = given.filter(([k]) => !params.some(([p]) => p === k));
    if (flow && baked.length) steps = fillParams(steps, Object.fromEntries(baked));
    let scope = words(name).map((w, i) => (i ? w[0].toUpperCase() + w.slice(1) : w)).join('') || 'shared';
    if (['fake', 'random', 'secret', 'date'].includes(scope)) scope += 'Steps';
    // The steps see their parameters under their own name, so they never overwrite the test's data.
    if (params.length) steps = fillParams(steps, Object.fromEntries(params.map(([k]) => [k, `\${${scope}.${k}}`])));
    const ops: Op[] = params.map(([k]) => ({ on: 'data' as const, fn: 'set', args: [{ raw: `${scope}.${k}` }, T(k)] }));
    let timeoutMs = a.timeoutMs;
    const missing: string[] = [];
    for (const s of steps.filter((x) => !x.disabled)) {
      if (s.always && !a.always) this.warn(`Clean-up steps inside the shared steps "${name}" run in their place, not after a failure.`);
      for (const p of this.pieces(s, missing, depth + 1)) {
        timeoutMs = Math.max(timeoutMs ?? 0, p.timeoutMs ?? 0) || undefined;
        const lit = literal(p);
        ops.push(...(s.optional ? [{ on: 'ui' as const, fn: 'optionally', args: [], body: lit }] : lit));
      }
    }
    lost.push(...missing);
    if (!ops.some((o) => o.on !== 'data')) return [];
    const parts: Part[] = ['I do the ', `"${name}"${/steps?$/i.test(name) ? '' : ' steps'}`];
    params.forEach(([k], i) => parts.push(i ? (i === params.length - 1 ? ' and ' : ', ') : ' with ', `${words(k).join(' ') || k} `, { text: k }));
    if (!flow && given.length) parts.push(` with ${given.map(([k, v]) => `${words(k).join(' ') || 'value'} "${cleanLabel(v)}"`).join(' and ')}`);
    return [{ kind: 'when', parts, values: Object.fromEntries(params), ops, timeoutMs }];
  }

  // --------------------------------------------------------------- assemble

  private assemble(drafts: DraftScenario[], texts: Part[][], layout: ProjectLayout, tests: number): ProjectPlan {
    const names = new Map<string, number>();
    const scenarios: Scenario[] = drafts.map(({ steps, trailing, feature: _f, ...s }) => {
      const n = (names.get(s.name.toLowerCase()) ?? 0) + 1;
      names.set(s.name.toLowerCase(), n);
      let columns = s.examples?.columns ?? [];
      // A value that happens to contain "<name>" must not be mistaken for the Examples column.
      const all = JSON.stringify(steps.map((u) => [texts[u.def], u.values]));
      const rename = new Map(columns.map((c) => { let x = c; while (all.includes(`<${x}>`)) x += '_'; return [c, x]; }));
      const inText = (v: string) => v.split(PLACEHOLDER).map((part, i) => (i % 2 === 0 ? featureText(part) : rename.has(part) ? `<${rename.get(part)}>` : featureText(`\${${part}}`))).join('');
      columns = columns.map((c) => rename.get(c)!);
      let last: string | undefined;
      const out: ScenarioStep[] = steps.map((u) => {
        const text = texts[u.def].map((p) => (typeof p === 'string' ? p : 'int' in p ? String(u.values[p.int]) : 'text' in p ? `"${inText(String(u.values[p.text] ?? ''))}"` : '')).join('');
        const word = u.kind === 'given' ? 'Given' : u.kind === 'when' ? 'When' : 'Then';
        const keyword = word === last ? 'And' : word;
        last = word;
        return { keyword, text, def: u.def, ...(u.table ? { table: u.table.map(([k, v]) => [k, v.replace(/^<(.+)>$/, (m, c) => (rename.has(c) ? `<${rename.get(c)}>` : m))]) } : {}), ...(u.comments.length ? { comments: u.comments } : {}) };
      });
      return { ...s, name: n > 1 ? `${s.name} (${n})` : s.name, comments: trailing, steps: out, ...(s.examples ? { examples: { columns, rows: s.examples.rows } } : {}) };
    });
    let features: FeatureFile[];
    if (layout === 'single') features = scenarios.length ? [{ file: fileBase(this.input.projectName), name: title(this.input.projectName) || 'Recorded tests', scenarios }] : [];
    else {
      const used = new Set<string>();
      features = scenarios.map((s) => {
        let file = fileBase(s.name);
        for (let n = 2; used.has(file); n++) file = `${fileBase(s.name)}_${n}`;
        used.add(file);
        return { file, name: s.name, scenarios: [s] };
      });
    }
    const elements = this.elements.map(({ pages: _p, base: _b, uses: _u, ...e }) => e);
    const pageNames = [...new Set(elements.map((e) => e.page))].sort((a, b) => Number(a === 'Shared') - Number(b === 'Shared') || a.localeCompare(b));
    const pages = layout === 'single'
      ? (elements.length ? [{ name: 'All', elements: pageNames.flatMap((p) => elements.filter((e) => e.page === p)) }] : [])
      : pageNames.map((p) => ({ name: p, elements: elements.filter((e) => e.page === p) }));
    const files = [...new Set(this.defs.map((d) => d.file))].sort((a, b) => Number(b === 'Common') - Number(a === 'Common') || Number(b === 'Shared') - Number(a === 'Shared') || a.localeCompare(b));
    return {
      features, pages, elements, stepFiles: files,
      steps: this.defs.map(({ core: _c, optional: _o, timeoutMs: _t, ...d }) => d),
      warnings: this.warnings, baseUrl: this.baseUrl, secrets: [...this.secrets].sort(), uploads: [...this.uploads.values()], apps: [...this.apps.values()], uses: this.uses,
      stats: {
        tests, scenarios: scenarios.length, steps: scenarios.reduce((n, s) => n + s.steps.length, 0), stepDefinitions: this.defs.length,
        elements: elements.length, elementUses: this.elements.reduce((n, e) => n + e.uses, 0),
      },
    };
  }
}

const int = (n: unknown) => { const v = Math.trunc(Number(n)); return Number.isFinite(v) ? v : 0; };
/** Tab aliases "page", "page1"… as people count them: 1, 2… */
const tabNumber = (alias: string | undefined) => { const m = /^page(\d{1,4})$/.exec(alias ?? ''); return m ? Number(m[1]) + 1 : 1; };
const fileBase = (name: string) => words(name).join('_') || 'recorded_flow';

/** Joins neighbouring plain words into one part. */
function merge(parts: Part[]): Part[] {
  const out: Part[] = [];
  for (const p of parts) {
    if (typeof p === 'string' && typeof out[out.length - 1] === 'string') out[out.length - 1] = `${out[out.length - 1] as string}${p}`;
    else out.push(p);
  }
  return out;
}

/** The calls of a sentence with its values written in the code (inside shared steps and clean-up). */
function literal(p: Piece): Op[] {
  const arg = (x: Arg): Arg => {
    if ('param' in x) return { text: String(p.values[x.param] ?? '') };
    if ('num' in x) return { int: Number(p.values[x.num]) };
    if ('secret' in x && 'param' in x.secret) return { secret: { raw: String(p.values[x.secret.param]) } };
    return x;
  };
  const walk = (ops: Op[]): Op[] => ops.map((o) => ({ ...o, args: o.args.map(arg), ...(o.body ? { body: walk(o.body) } : {}) }));
  return walk(p.ops);
}

function walkTargets(actions: Action[]): unknown[] {
  return actions.map((a) => [a.target?.selectors, a.target?.framePath, a.type === 'dragTo' ? a.destination?.selectors : undefined]);
}
