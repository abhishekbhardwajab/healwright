import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Locator, Page } from 'playwright';
import { STANDARD_LABEL, STANDARD_TAGS, criteriaFromTags, type A11yStandard } from './standards.js';
import {
  A11Y_LIMITS, IMPACT_ORDER, impactRank, type A11yImpact, type A11yMode, type A11yNode, type A11yOptions, type A11yReport,
  type A11yScan, type A11yViolation,
} from './types.js';

const require = createRequire(import.meta.url);
let axeSource: string | undefined;
let axeVersion = '';
export function axe(): string {
  if (!axeSource) {
    axeSource = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
    axeVersion = (require('axe-core/package.json') as { version: string }).version;
  }
  return axeSource;
}

/** Raw shape of an axe-core result entry (only what we read). */
interface AxeRule {
  id: string;
  impact?: string | null;
  tags: string[];
  description: string;
  help: string;
  helpUrl?: string;
  nodes: Array<{ html: string; target: unknown[]; failureSummary?: string; impact?: string | null }>;
}
interface AxeResults { violations: AxeRule[]; incomplete: AxeRule[]; passes?: AxeRule[] }

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const targetText = (t: unknown[]): string => t.map((x) => (Array.isArray(x) ? x.join(' >>> ') : String(x))).join(' >>> ');
const pageKey = (url: string) => url.split('#')[0];

/**
 * Runs WCAG checks during one replay and keeps the merged results.
 *
 * Deterministic and offline: axe-core is injected from node_modules (no CDN),
 * via evaluate so a page's Content-Security-Policy cannot block it. HTML
 * snippets are clipped and passed through `mask` so recorded secrets never
 * reach reports.
 */
export class A11yCollector {
  readonly mode: A11yMode;
  private readonly opts: Pick<A11yOptions, 'failOn' | 'bestPractices'>;
  readonly standard: A11yStandard;
  private readonly tags: string[];
  private readonly ignore: Set<string>;
  private readonly seenPages = new Set<string>();
  private readonly byRule = new Map<string, A11yViolation>();
  private readonly nodeKeys = new Set<string>();
  private readonly review = new Map<string, { id: string; help: string; wcag: string[]; nodeCount: number }>();
  private readonly scans: A11yScan[] = [];

  constructor(opts: A11yOptions, private mask: (s: string) => string = (s) => s) {
    // Options can come from an API request: keep only known values.
    this.opts = {
      ...(IMPACT_ORDER.includes(opts.failOn as A11yImpact) ? { failOn: opts.failOn } : {}),
      bestPractices: opts.bestPractices === true,
    };
    this.mode = (['off', 'pages', 'every-step'] as const).includes(opts.mode as A11yMode) ? opts.mode! : 'pages';
    this.standard = opts.standard && opts.standard in STANDARD_TAGS ? opts.standard : 'wcag22aa';
    this.tags = [...STANDARD_TAGS[this.standard], ...(opts.bestPractices ? ['best-practice'] : [])];
    this.ignore = new Set((Array.isArray(opts.ignoreRules) ? opts.ignoreRules : []).slice(0, 200).map(String));
  }

  get enabled() { return this.mode !== 'off'; }
  /** Failing elements found so far. */
  get findings() { let n = 0; for (const v of this.byRule.values()) n += v.nodeCount; return n; }

  /**
   * Scan the page if this state has not been scanned yet. In "pages" mode a
   * state is a URL (without hash); "every-step" scans after every step, which
   * also catches dialogs, menus and validation messages that do not change the URL.
   */
  async maybeScan(page: Page, stepIndex: number, force = false): Promise<void> {
    if (!this.enabled || page.isClosed()) return;
    if (this.scans.length >= A11Y_LIMITS.scansPerRun) return;
    const url = page.url();
    if (!/^(https?|file):/.test(url)) return;
    const key = pageKey(url);
    if (this.mode === 'pages' && !force && this.seenPages.has(key)) return;
    this.seenPages.add(key);
    await this.scan(page, stepIndex);
  }

  private async scan(page: Page, stepIndex: number) {
    const started = Date.now();
    const url = page.url();
    const entry: A11yScan = { url: this.mask(url), title: '', stepIndex, at: started, durationMs: 0, violations: 0, incomplete: 0, passes: 0 };
    try {
      const src = axe();
      // Child frames need their own copy for axe to look inside them.
      await Promise.all(page.frames().map((f) => f.evaluate(`if (!window.axe) { ${src}\n }`).catch(() => {})));
      entry.title = this.mask(await page.title().catch(() => ''));
      const res = await page.evaluate(async (tags: string[]) => {
        const w = window as unknown as { axe: { run: (ctx: unknown, o: unknown) => Promise<unknown> } };
        return w.axe.run(document, { runOnly: { type: 'tag', values: tags }, resultTypes: ['violations', 'incomplete'], iframes: true, elementRef: false });
      }, this.tags) as AxeResults;
      const violations = res.violations.filter((r) => !this.ignore.has(r.id));
      entry.violations = violations.reduce((n, r) => n + r.nodes.length, 0);
      entry.incomplete = res.incomplete.length;
      entry.passes = res.passes?.length ?? 0;
      for (const r of violations) this.addRule(r, url, stepIndex);
      for (const r of res.incomplete) {
        if (this.ignore.has(r.id)) continue;
        const cur = this.review.get(r.id) ?? { id: r.id, help: r.help, wcag: criteriaFromTags(r.tags), nodeCount: 0 };
        cur.nodeCount += r.nodes.length;
        this.review.set(r.id, cur);
      }
    } catch (e) {
      entry.error = clip(String((e as Error)?.message ?? e).split('\n')[0], 300);
    }
    entry.durationMs = Date.now() - started;
    this.scans.push(entry);
  }

  private addRule(r: AxeRule, url: string, stepIndex: number) {
    for (const n of r.nodes) {
      this.add({
        id: r.id,
        impact: ((n.impact ?? r.impact ?? 'moderate') as A11yImpact),
        help: r.help,
        description: r.description,
        helpUrl: r.helpUrl,
        wcag: criteriaFromTags(r.tags),
        engine: 'axe-core',
      }, { target: targetText(n.target), html: n.html, failureSummary: n.failureSummary, url, stepIndex });
    }
  }

  private add(rule: Omit<A11yViolation, 'nodes' | 'nodeCount'>, node: A11yNode) {
    // The same element on the same page is one finding, however many steps saw it.
    const key = `${rule.id}|${pageKey(node.url)}|${node.target}`;
    if (this.nodeKeys.has(key)) return;
    this.nodeKeys.add(key);
    let v = this.byRule.get(rule.id);
    if (!v) {
      if (this.byRule.size >= A11Y_LIMITS.rules) return;
      v = { ...rule, nodes: [], nodeCount: 0 };
      this.byRule.set(rule.id, v);
    }
    if (impactRank(rule.impact) > impactRank(v.impact)) v.impact = rule.impact;
    v.nodeCount++;
    if (v.nodes.length < A11Y_LIMITS.nodesPerRule) {
      v.nodes.push({
        target: clip(this.mask(node.target), 300),
        html: clip(this.mask(node.html.replace(/\s+/g, ' ')), A11Y_LIMITS.html),
        failureSummary: node.failureSummary ? clip(this.mask(node.failureSummary), 600) : undefined,
        url: this.mask(node.url),
        stepIndex: node.stepIndex,
      });
    }
  }

  /**
   * healwright's own check, which a page scanner cannot do: the test clicks or
   * types into this element, so a keyboard user must be able to reach it too
   * (WCAG 2.1.1). Native controls, links, labels and anything with a
   * non-negative tabindex pass.
   */
  async checkInteraction(loc: Locator, page: Page, stepIndex: number, actionType: string): Promise<void> {
    if (!this.enabled || this.ignore.has('hw-keyboard-operable')) return;
    const info = await loc.evaluate((el: Element) => {
      const sel = 'a[href],area[href],button,input:not([type=hidden]),select,textarea,summary,label,option,iframe,[tabindex]:not([tabindex^="-"]),[contenteditable=""],[contenteditable="true"],audio[controls],video[controls]';
      const ok = !!el.closest(sel) || (el as HTMLElement).isContentEditable;
      const disabled = (el as HTMLButtonElement).disabled === true;
      const path: string[] = [];
      for (let e: Element | null = el; e && e.nodeType === 1 && path.length < 4; e = e.parentElement) {
        const id = e.id ? `#${CSS.escape(e.id)}` : '';
        const cls = !id && typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/).slice(0, 2).map((c) => CSS.escape(c)).join('.') : '';
        path.unshift(e.tagName.toLowerCase() + id + cls);
        if (id) break;
      }
      return { ok, disabled, html: el.outerHTML.slice(0, 600), target: path.join(' > '), role: el.getAttribute('role') ?? '' };
    }, undefined, { timeout: 2000 }).catch(() => null);
    if (!info || info.ok || info.disabled) return;
    this.add({
      id: 'hw-keyboard-operable',
      impact: 'serious',
      help: 'Elements the test clicks must be reachable and operable with the keyboard',
      description: `The test ${actionType === 'fill' ? 'types into' : 'clicks'} this element, but it is not a native control and has no tabindex, so keyboard and screen reader users cannot ${actionType === 'fill' ? 'reach' : 'activate'} it.${info.role ? ` It has role="${info.role}" but role alone does not make it focusable.` : ''}`,
      helpUrl: 'https://www.w3.org/WAI/WCAG22/Understanding/keyboard.html',
      wcag: ['2.1.1'],
      engine: 'healwright',
    }, {
      target: info.target, html: info.html, url: page.url(), stepIndex,
      failureSummary: 'Fix any of the following:\n  Use a <button> or <a href> instead of a generic element\n  Add tabindex="0" plus Enter/Space key handling',
    });
  }

  /** Steps that drag need a single-pointer alternative (WCAG 2.5.7): flag for a person to confirm. */
  noteDrag() {
    if (!this.enabled) return;
    const cur = this.review.get('hw-dragging-alternative') ?? { id: 'hw-dragging-alternative', help: 'This flow drags an element: confirm there is a click-only way to do the same thing', wcag: ['2.5.7'], nodeCount: 0 };
    cur.nodeCount++;
    this.review.set(cur.id, cur);
  }

  report(): A11yReport {
    const violations = [...this.byRule.values()].sort((a, b) => impactRank(b.impact) - impactRank(a.impact) || b.nodeCount - a.nodeCount);
    const totals = { rules: violations.length, nodes: 0, critical: 0, serious: 0, moderate: 0, minor: 0 };
    for (const v of violations) { totals.nodes += v.nodeCount; totals[v.impact] += v.nodeCount; }
    const failOn = this.opts.failOn;
    return {
      standard: this.standard,
      standardLabel: STANDARD_LABEL[this.standard] + (this.opts.bestPractices ? ' + best practices' : ''),
      engine: `axe-core ${axeVersion || 'unknown'} + healwright interaction checks`,
      mode: this.mode,
      ...(failOn ? { failOn } : {}),
      failed: !!failOn && violations.some((v) => impactRank(v.impact) >= impactRank(failOn)),
      scans: this.scans,
      violations,
      needsReview: [...this.review.values()].sort((a, b) => b.nodeCount - a.nodeCount),
      totals,
    };
  }
}

/** One-line summary for logs and CI output: "3 rules, 7 elements (2 critical, 5 serious)". */
export function a11ySummary(r: Pick<A11yReport, 'totals'>): string {
  const t = r.totals;
  if (!t.nodes) return 'no violations';
  const parts = (['critical', 'serious', 'moderate', 'minor'] as const).filter((k) => t[k]).map((k) => `${t[k]} ${k}`);
  return `${t.rules} rule${t.rules === 1 ? '' : 's'}, ${t.nodes} element${t.nodes === 1 ? '' : 's'} (${parts.join(', ')})`;
}

/** Violations at or above an impact. */
export function blocking(r: A11yReport, failOn: A11yImpact): A11yViolation[] {
  return r.violations.filter((v) => impactRank(v.impact) >= impactRank(failOn));
}
