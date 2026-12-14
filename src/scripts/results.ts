import type { RunReport } from '../ci/types.js';
import type { ScriptRunTotals, ScriptTestResult } from './types.js';

/**
 * Reads test results that other frameworks write:
 *
 *   JUnit XML   pytest --junitxml, Maven Surefire/Failsafe, Gradle, TestNG,
 *               Playwright/Cypress/WebdriverIO/Jest junit reporters, Robot
 *               Framework --xunit, go-junit-report, NUnit/xUnit junit loggers
 *   TRX         dotnet test --logger trx (MSTest, NUnit, xUnit)
 *   results.json from healwright's own CLI
 *
 * The XML reader is a small tokenizer written for this: it never expands
 * DTDs or external entities (no XXE), and stops at fixed sizes.
 */

export const MAX_RESULT_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_CASES = 20_000;

interface XmlNode { name: string; attrs: Record<string, string>; children: XmlNode[]; text: string }

const ENT: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

/** Parses XML into a tree. Tolerant of what test tools write; not a validating parser. */
export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  let i = 0;
  const n = xml.length;
  let nodes = 0;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) { stack.at(-1)!.text += decode(xml.slice(i)); break; }
    if (lt > i) stack.at(-1)!.text += decode(xml.slice(i, lt));
    if (xml.startsWith('<!--', lt)) { const e = xml.indexOf('-->', lt + 4); i = e < 0 ? n : e + 3; continue; }
    if (xml.startsWith('<![CDATA[', lt)) { const e = xml.indexOf(']]>', lt + 9); stack.at(-1)!.text += xml.slice(lt + 9, e < 0 ? n : e); i = e < 0 ? n : e + 3; continue; }
    if (xml.startsWith('<?', lt)) { const e = xml.indexOf('?>', lt + 2); i = e < 0 ? n : e + 2; continue; }
    if (xml.startsWith('<!', lt)) {
      // DOCTYPE (with an internal subset in [...]) is skipped, never interpreted.
      let depth = 0, j = lt + 2;
      for (; j < n; j++) { const ch = xml[j]; if (ch === '[') depth++; else if (ch === ']') depth--; else if (ch === '>' && depth <= 0) break; }
      i = j + 1; continue;
    }
    if (xml[lt + 1] === '/') {
      const e = xml.indexOf('>', lt);
      const name = xml.slice(lt + 2, e < 0 ? n : e).trim();
      // Pop to the matching open tag (tolerates unclosed children).
      for (let k = stack.length - 1; k > 0; k--) if (stack[k].name === name) { stack.length = k; break; }
      i = e < 0 ? n : e + 1; continue;
    }
    // Start tag: find its end, skipping quoted attribute values.
    let j = lt + 1, q = '';
    for (; j < n; j++) { const ch = xml[j]; if (q) { if (ch === q) q = ''; } else if (ch === '"' || ch === "'") q = ch; else if (ch === '>') break; }
    const body = xml.slice(lt + 1, j);
    const selfClose = body.endsWith('/');
    const m = /^([^\s/>]+)/.exec(body);
    if (!m) { i = j + 1; continue; }
    const node: XmlNode = { name: m[1], attrs: {}, children: [], text: '' };
    const re = /([^\s=/]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
    let a: RegExpExecArray | null;
    const rest = body.slice(m[1].length);
    while ((a = re.exec(rest))) node.attrs[a[1]] = decode(a[3] ?? a[4] ?? '');
    if (++nodes > MAX_CASES * 20) throw new Error('Result file has too many elements');
    stack.at(-1)!.children.push(node);
    if (!selfClose) stack.push(node);
    i = j + 1;
  }
  return root;
}

const local = (name: string) => name.replace(/^.*:/, '');
function* walk(n: XmlNode): Generator<XmlNode> { yield n; for (const c of n.children) yield* walk(c); }
const kids = (n: XmlNode, name: string) => n.children.filter((c) => local(c.name) === name);
const firstLines = (s: string, max = 1500) => { const t = s.trim(); return t.length > max ? t.slice(0, max - 1) + '…' : t; };

export interface ParsedResults {
  format: 'junit' | 'trx' | 'healwright' | 'none';
  tests: ScriptTestResult[];
}

function seconds(v: string | undefined) { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : 0; }

export function parseJUnit(xml: string): ScriptTestResult[] {
  const root = parseXml(xml);
  const out: ScriptTestResult[] = [];
  const visit = (n: XmlNode, suite: string | undefined) => {
    for (const c of n.children) {
      const name = local(c.name);
      if (name === 'testsuite' || name === 'testsuites') visit(c, c.attrs.name || suite);
      else if (name === 'testcase') {
        const group = c.attrs.classname || c.attrs.class || suite || c.attrs.file;
        const caseName = c.attrs.name || '(unnamed)';
        const failure = kids(c, 'failure')[0] ?? kids(c, 'error')[0];
        const skipped = kids(c, 'skipped')[0];
        // Surefire's rerunFailingTestsCount: flakyFailure/flakyError = passed on a re-run.
        const flaky = [...kids(c, 'flakyFailure'), ...kids(c, 'flakyError')];
        const reruns = [...kids(c, 'rerunFailure'), ...kids(c, 'rerunError')];
        const outcome: ScriptTestResult['outcome'] = failure ? 'failed' : skipped ? 'skipped' : flaky.length ? 'flaky' : 'passed';
        const err = failure ?? flaky[0];
        const message = err ? firstLines([err.attrs.message, err.text].filter(Boolean).join('\n')) : undefined;
        out.push({
          id: `${group ? `${group} › ` : ''}${caseName}`.slice(0, 500),
          name: caseName.slice(0, 300), ...(group ? { group: group.slice(0, 300) } : {}),
          outcome, durationMs: seconds(c.attrs.time),
          ...(message ? { error: message } : {}),
          ...(flaky.length || reruns.length ? { attempts: 1 + flaky.length + reruns.length } : {}),
        });
        if (out.length > MAX_CASES) throw new Error(`More than ${MAX_CASES} test cases in one result file`);
      } else visit(c, suite);
    }
  };
  visit(root, undefined);
  return out;
}

/** "00:00:01.2345678" → ms. */
function trxDuration(v: string | undefined) {
  const m = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(v ?? '');
  return m ? Math.round(((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000) : 0;
}

export function parseTrx(xml: string): ScriptTestResult[] {
  const root = parseXml(xml);
  const classes = new Map<string, string>();
  for (const n of walk(root)) {
    if (local(n.name) === 'UnitTest') {
      const tm = n.children.find((c) => local(c.name) === 'TestMethod');
      if (n.attrs.id && tm?.attrs.className) classes.set(n.attrs.id, tm.attrs.className.split(',')[0]);
    }
  }
  const out: ScriptTestResult[] = [];
  for (const n of walk(root)) {
    if (local(n.name) !== 'UnitTestResult') continue;
    const o = (n.attrs.outcome ?? '').toLowerCase();
    const outcome: ScriptTestResult['outcome'] = o === 'passed' ? 'passed' : o === 'failed' || o === 'error' || o === 'timeout' || o === 'aborted' ? 'failed' : 'skipped';
    let message: string | undefined;
    for (const x of walk(n)) if (local(x.name) === 'Message' && x.text.trim()) { message = firstLines(x.text); break; }
    const group = classes.get(n.attrs.testId ?? '');
    const name = n.attrs.testName || '(unnamed)';
    out.push({ id: `${group ? `${group} › ` : ''}${name}`.slice(0, 500), name: name.slice(0, 300), ...(group ? { group } : {}), outcome, durationMs: trxDuration(n.attrs.duration), ...(outcome === 'failed' && message ? { error: message } : {}) });
    if (out.length > MAX_CASES) throw new Error(`More than ${MAX_CASES} test cases in one result file`);
  }
  return out;
}

export function parseHealwrightReport(json: string): ScriptTestResult[] {
  const r = JSON.parse(json) as RunReport;
  if (r?.tool !== 'healwright' || !Array.isArray(r.tests)) throw new Error('Not a healwright results.json');
  return r.tests.slice(0, MAX_CASES).map((t) => ({
    id: `${t.name}${t.browser && t.browser !== 'chromium' ? ` [${t.browser}]` : ''}`.slice(0, 500),
    name: String(t.name).slice(0, 300),
    outcome: t.outcome, durationMs: Math.max(0, Number(t.durationMs) || 0),
    ...(t.error ? { error: firstLines(String(t.error)) } : {}),
    ...(t.attempts?.length > 1 ? { attempts: t.attempts.length } : {}),
  }));
}

/** Detects the format from the content and parses it. */
export function parseResultFile(name: string, text: string): ParsedResults {
  const head = text.slice(0, 2000).trimStart();
  if (head.startsWith('{')) return { format: 'healwright', tests: parseHealwrightReport(text) };
  if (/<TestRun[\s>]/.test(head) || /\.trx$/i.test(name)) return { format: 'trx', tests: parseTrx(text) };
  if (/<(testsuites|testsuite|testcase)[\s>/]/.test(text.slice(0, 20_000))) return { format: 'junit', tests: parseJUnit(text) };
  return { format: 'none', tests: [] };
}

/**
 * Merges results from several files. The same test id reported twice (a
 * framework that writes one file per attempt) keeps the last outcome, and
 * fail-then-pass becomes flaky.
 */
export function mergeResults(lists: ScriptTestResult[][]): ScriptTestResult[] {
  const byId = new Map<string, ScriptTestResult>();
  for (const list of lists) {
    for (const t of list) {
      const prev = byId.get(t.id);
      if (!prev) { byId.set(t.id, t); continue; }
      if (prev.outcome === 'failed' && t.outcome === 'passed') byId.set(t.id, { ...t, outcome: 'flaky', attempts: (prev.attempts ?? 1) + 1, error: prev.error });
      else byId.set(t.id, { ...t, attempts: (prev.attempts ?? 1) + (t.attempts ?? 1) });
    }
  }
  return [...byId.values()];
}

export function totalsOf(tests: ScriptTestResult[]): ScriptRunTotals {
  const t = { total: tests.length, passed: 0, failed: 0, skipped: 0, flaky: 0 };
  for (const x of tests) t[x.outcome]++;
  return t;
}
