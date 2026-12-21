import { generatedCode } from '../data/codegen.js';
import { isGenerator } from '../data/generators.js';
import type { Action, ElementTarget, TestCase, Assertion } from '../model/actions.js';
import { describeAction } from '../model/actions.js';
import { frameRootCode, jsInt, jsString, locatorCode } from '../selectors/locator.js';
import { flattenFlows } from '../flows/resolve.js';

export interface CodegenOptions {
  /** Hoist locators used more than once into named constants. */
  reuseLocators?: boolean;
  /** Emit fallback selectors as comments under each step. */
  fallbackComments?: boolean;
  /** Emit the step description as a comment above each step. */
  stepComments?: boolean;
}

// Everything below writes values from a test into TypeScript source. A test can
// come from an imported file or a teammate's edit, so no value is trusted to be
// well-formed: strings go through jsString, numbers through jsInt, identifiers
// through ident, and comments through comment (all line terminators removed).
const q = jsString;
/**
 * A regular expression literal. Every "/" is escaped, every backslash keeps
 * its partner, and line terminators become escapes, so no pattern can end the
 * literal early. A pattern that is not a valid regular expression becomes
 * new RegExp('...'), which fails at run time instead of breaking the file.
 */
const re = (raw: unknown) => {
  const s = String(raw ?? '');
  try { new RegExp(s); } catch { return `new RegExp(${q(s)})`; }
  const lt: Record<string, string> = { '\n': 'n', '\r': 'r', '\u2028': 'u2028', '\u2029': 'u2029' };
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      const n = s[i + 1];
      if (n === undefined) out += '\\\\';
      else { out += '\\' + (lt[n] ?? n); i++; }
    } else if (c === '/') out += '\\/';
    else if (lt[c]) out += '\\' + lt[c];
    else out += c;
  }
  return `/${out || '(?:)'}/`;
};
/** One-line comment text: CR, LF, U+2028 and U+2029 all end a // comment in JavaScript. */
const comment = (s: unknown) => String(s ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ');
/** Page variables are page, page1, page2...; anything else falls back to page. */
const ident = (s: unknown, fallback = 'page') => (typeof s === 'string' && /^page\d{0,4}$/.test(s) ? s : fallback);
/** Environment variable names for secrets. */
const envVar = (s: string) => (/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(s) ? `process.env.${s}` : `process.env[${q(s)}]`);

/**
 * Generate a standalone @playwright/test spec from the action model.
 * Pure function: no browser needed, safe to call on every edit.
 */
export function generatePlaywrightTest(test: Pick<TestCase, 'name' | 'actions' | 'variables'> & Partial<Pick<TestCase, 'dataRows' | 'device' | 'viewport' | 'network'>>, opts: CodegenOptions = {}): string {
  const o = { reuseLocators: true, fallbackComments: false, stepComments: true, ...opts };
  // Shared steps are written out in place (resolve them first to include their steps).
  const actions = flattenFlows(test.actions).filter((a) => !a.disabled);
  const lines: string[] = [];
  let pad = '  ';
  const out = (s = '') => lines.push(s ? pad + s : '');

  // Test data: variables become env-overridable constants; secrets come only from env.
  const varNames = Object.keys(test.variables ?? {});
  const secretNames = [...new Set(actions.flatMap((a) => (a.type === 'fill' && a.secretVariable ? [a.secretVariable] : [])))];

  // Reusable locators: targets referenced 2+ times on the first tab.
  const hoisted = new Map<string, string>();
  if (o.reuseLocators) {
    const counts = new Map<string, { n: number; t: ElementTarget }>();
    for (const a of actions) {
      for (const t of targetsOf(a)) {
        if (a.pageAlias !== 'page' || !t.selectors[0]) continue;
        const key = targetCode('page', t);
        const c = counts.get(key) ?? { n: 0, t };
        c.n++; counts.set(key, c);
      }
    }
    const used = new Set<string>();
    for (const [code, { n, t }] of counts) {
      if (n < 2) continue;
      let name = varNameFor(t);
      for (let i = 2; used.has(name); i++) name = varNameFor(t) + i;
      used.add(name);
      hoisted.set(code, name);
    }
  }

  const loc = (alias: string, t: ElementTarget) => {
    const code = targetCode(alias, t);
    return hoisted.get(code) ?? code;
  };

  // ${name} references: variables, data-row columns, generators.
  const rows = test.dataRows?.length ? test.dataRows : undefined;
  const rowCols = new Set(rows?.flatMap((r) => Object.keys(r)) ?? []);
  const texts = actions.flatMap((a) => (a.type === 'fill' && !a.secretVariable ? [a.value] : a.type === 'select' ? a.values : a.type === 'assert' && !a.assertion.regex && a.assertion.expected ? [a.assertion.expected] : []));
  const exprs = texts.flatMap((v) => [...v.matchAll(/\$\{([^{}]+)\}/g)].map((m) => m[1]));
  const gen = generatedCode(exprs.filter((e) => !varNames.includes(e) && !rowCols.has(e)));

  const device = test.device;
  const usesSwipe = actions.some((a) => a.type === 'swipe');
  lines.push(`import { test, expect${device ? ', devices' : ''} } from '@playwright/test';`);
  if (usesSwipe) lines.push(`import type { Locator, Page } from '@playwright/test';`);
  lines.push('');
  if (device) {
    // defaultBrowserType is dropped: it can only be set per project, and the test should run in any browser.
    lines.push(`// Mobile web: emulates ${device.name}${device.landscape ? ' in landscape' : ''} (viewport, user agent, touch).`);
    lines.push(`const { defaultBrowserType: _browser, ...device } = devices[${q(device.name)}];`);
    if (device.landscape && test.viewport) lines.push(`test.use({ ...device, viewport: { width: ${jsInt(test.viewport.width)}, height: ${jsInt(test.viewport.height)} } });`);
    else lines.push('test.use(device);');
    lines.push('');
  }
  if (varNames.length) {
    lines.push('const testData = {');
    for (const v of varNames) lines.push(`  ${safeKey(v)}: process.env.${envName(v)} ?? ${q(test.variables[v])},`);
    lines.push('};');
    lines.push('');
  }
  lines.push(...gen.prelude);
  const testStart = lines.length;
  if (rows) {
    lines.push(`// Data-driven: one test per row; each column is available as row.<column>.`);
    lines.push(`const rows: Array<Record<string, string>> = ${JSON.stringify(rows, null, 2).replace(/\n/g, '\n')};`);
    lines.push('');
    lines.push('for (const [i, row] of rows.entries()) {');
    lines.push(`test(\`\${${q(test.name || 'Recorded flow')}} [row \${i + 1}]\`, async ({ page }) => {`);
  } else lines.push(`test(${q(test.name || 'Recorded flow')}, async ({ page }) => {`);
  if (gen.init) { out(gen.init); if (!hoisted.size) out(); }
  const rules = (Array.isArray(test.network) ? test.network : []).filter((r) => !r.disabled);
  const counters: Array<{ name: string; url: string }> = [];
  if (rules.length) {
    out('// Network rules (healwright): fake, block or watch requests for every tab');
    rules.forEach((r, i) => {
      // A /regex/ goes through re() (escaped literal), so a rule can never inject code into the spec.
      const rx = /^\/(.+)\/([gimsuy]*)$/.exec(String(r.url ?? ''));
      const flags = rx ? [...new Set(rx[2])].join('') : '';
      const lit = rx ? re(rx[1]) : '';
      const matcher = !rx ? q(r.url) : lit.startsWith('/') ? lit + flags : `new RegExp(${q(rx[1])}, ${q(flags)})`;
      const counter = r.expectCalled ? `calls${i + 1}` : '';
      if (counter) { out(`let ${counter} = 0;`); counters.push({ name: counter, url: r.url }); }
      const body: string[] = [];
      if (r.method) body.push(`if (route.request().method() !== ${q(r.method)}) return route.fallback();`);
      if (counter) body.push(`${counter}++;`);
      switch (r.action) {
        case 'block': body.push(`await route.abort('blockedbyclient');`); break;
        case 'mock': case 'fail': body.push(`await route.fulfill({ status: ${jsInt(r.status ?? (r.action === 'fail' ? 500 : 200))}${r.contentType ? `, contentType: ${q(r.contentType)}` : ''}, body: ${q(r.body ?? '')} });`); break;
        case 'delay': body.push(`await new Promise((r) => setTimeout(r, ${jsInt(r.delayMs ?? 2000)}));`, 'await route.fallback();'); break;
        case 'watch': body.push('await route.fallback();'); break;
      }
      out(`await page.context().route(${matcher}, async (route) => {${r.note ? ` // ${comment(r.note)}` : ''}`);
      for (const l of body) out('  ' + l);
      out('});');
    });
    out();
  }
  if (hoisted.size) {
    for (const [code, name] of hoisted) out(`const ${name} = ${code};`);
    out();
  }

  // Values saved by API steps become constants in the spec.
  const extracted = new Set(actions.flatMap((a) => (a.type === 'api' ? (a.extract ?? []).map((x) => x.variable) : [])));
  const fillValue = (v: string) => {
    let any = false;
    // Any "${" that is not a complete ${name} reference is escaped first, so a value can never open an expression in the generated code.
    const tpl = v.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{(?![^{}]+\})/g, '\\${').replace(/(?<!\\)\$\{([^{}]+)\}/g, (m, n: string) => {
      const ref = extracted.has(n) ? safeIdent(n) : rowCols.has(n) ? `row[${q(n)}]` : varNames.includes(n) ? `testData.${safeKey(n)}` : isGenerator(n) ? gen.ref(n) : undefined;
      if (!ref) return '\\' + m;
      any = true;
      return `\${${ref}}`;
    });
    return any ? '`' + tpl + '`' : q(v);
  };

  // Clean-up steps run in a finally block, so they run even when a step fails.
  const main = actions.filter((a) => !a.always);
  const cleanup = actions.filter((a) => a.always);
  const emit = (a: Action) => {
    const p = ident(a.pageAlias);
    if (o.stepComments) out(`// ${comment(a.name || describeAction(a))}`);
    const pre: string[] = [];
    const post: string[] = [];
    if (a.signals?.dialog) {
      const d = a.signals.dialog;
      pre.push(`${p}.once('dialog', (dialog) => dialog.${d.response === 'accept' ? 'accept' : 'dismiss'}(${d.response === 'accept' && d.promptText !== undefined ? q(d.promptText) : ''}));`);
    }
    if (a.signals?.popup) {
      const popup = ident(a.signals.popup, `page${actions.indexOf(a) + 1}`);
      pre.push(`const ${popup}Promise = ${p}.waitForEvent('popup');`);
      post.push(`const ${popup} = await ${popup}Promise;`);
    }
    if (a.signals?.download) {
      const v = `download${String(a.id ?? '').replace(/\W/g, '').slice(-6)}`;
      pre.push(`const ${v}Promise = ${p}.waitForEvent('download');`);
      post.push(`const ${v} = await ${v}Promise; // ${comment(a.signals.download.suggestedFilename)}`);
    }
    pre.forEach((l) => out(l));
    out(stepCode(a, p, loc, fillValue));
    post.forEach((l) => out(l));
    if (o.fallbackComments && a.target && a.target.selectors.length > 1) {
      for (const s of a.target.selectors.slice(1, 4)) out(`//   fallback: ${comment(locatorCode(frameRootCode(p, a.target.framePath), s))}`);
    }
    if (o.stepComments) out();
  };
  if (cleanup.length) {
    out('try {');
    pad = '    ';
    main.forEach(emit);
    while (lines[lines.length - 1] === '') lines.pop();
    pad = '  ';
    out('} finally {');
    pad = '    ';
    out('// Clean-up: runs even if a step above failed');
    cleanup.forEach(emit);
    while (lines[lines.length - 1] === '') lines.pop();
    pad = '  ';
    out('}');
  } else main.forEach(emit);
  while (lines[lines.length - 1] === '') lines.pop();
  if (counters.length) {
    out();
    for (const c of counters) out(`expect(${c.name}, ${q(`a request matching ${c.url}`)}).toBeGreaterThan(0);`);
  }
  lines.push('});');
  if (rows) {
    // indent the test inside the rows loop
    for (let i = testStart + 4; i < lines.length; i++) if (lines[i]) lines[i] = '  ' + lines[i];
    lines.push('}');
  }
  if (usesSwipe) lines.push('', ...SWIPE_HELPER);
  if (secretNames.length) {
    lines.unshift(`// Secrets are never recorded. Provide them via environment variables: ${comment(secretNames.join(', '))}`);
  }
  return lines.join('\n') + '\n';
}

function stepCode(a: Action, p: string, loc: (alias: string, t: ElementTarget) => string, fillValue: (v: string) => string): string {
  switch (a.type) {
    case 'navigate': return `await ${p}.goto(${q(a.url)});`;
    case 'goBack': return `await ${p}.goBack();`;
    case 'goForward': return `await ${p}.goForward();`;
    case 'reload': return `await ${p}.reload();`;
    case 'click': {
      const m = a.modifiers?.length ? `{ modifiers: [${a.modifiers.map(q).join(', ')}] }` : '';
      return `await ${loc(p, a.target)}.click(${m});`;
    }
    case 'dblclick': return `await ${loc(p, a.target)}.dblclick();`;
    case 'rightClick': return `await ${loc(p, a.target)}.click({ button: 'right' });`;
    case 'hover': return `await ${loc(p, a.target)}.hover();`;
    case 'fill':
      if (a.secretVariable) return `await ${loc(p, a.target)}.fill(${envVar(a.secretVariable)} ?? '');`;
      return `await ${loc(p, a.target)}.fill(${fillValue(a.value)});`;
    case 'clear': return `await ${loc(p, a.target)}.clear();`;
    case 'press': return a.target ? `await ${loc(p, a.target)}.press(${q(a.key)});` : `await ${p}.keyboard.press(${q(a.key)});`;
    case 'select': return `await ${loc(p, a.target)}.selectOption(${a.values.length === 1 ? fillValue(a.values[0]) : `[${a.values.map(fillValue).join(', ')}]`});`;
    case 'check': return `await ${loc(p, a.target)}.check();`;
    case 'uncheck': return `await ${loc(p, a.target)}.uncheck();`;
    case 'setInputFiles': {
      const files = (a.filePaths?.length ? a.filePaths : a.files).map(q);
      return `await ${loc(p, a.target)}.setInputFiles(${files.length === 1 ? files[0] : `[${files.join(', ')}]`});`;
    }
    case 'scroll':
      return a.target
        ? `await ${loc(p, a.target)}.evaluate((el) => el.scrollTo(${jsInt(a.x)}, ${jsInt(a.y)}));`
        : `await ${p}.evaluate(() => window.scrollTo(${jsInt(a.x)}, ${jsInt(a.y)}));`;
    case 'dragTo': return `await ${loc(p, a.target)}.dragTo(${loc(p, a.destination)});`;
    case 'tap': return `await ${loc(p, a.target)}.tap();`;
    case 'swipe': return `await swipe(${p}, ${a.target ? loc(p, a.target) : 'null'}, ${q(a.direction)}, ${a.distance});`;
    case 'wait':
      switch (a.wait) {
        case 'timeout': return `await ${p}.waitForTimeout(${jsInt(a.ms ?? 1000)}); // prefer an assertion over a fixed wait`;
        case 'loadState': return `await ${p}.waitForLoadState(${q(a.loadState ?? 'load')});`;
        case 'url': return `await ${p}.waitForURL(${a.urlPattern ? re(a.urlPattern) : "'**'"});`;
        case 'elementVisible': return `await ${loc(p, a.target!)}.waitFor({ state: 'visible' });`;
        case 'elementHidden': return `await ${loc(p, a.target!)}.waitFor({ state: 'hidden' });`;
      }
      break;
    case 'assert': return assertionCode(a.assertion, p, a.target ? loc(p, a.target) : undefined, fillValue);
    case 'switchTab': return `await ${p}.bringToFront();`;
    case 'closeTab': return `await ${p}.close();`;
    case 'useFlow': return `// Shared steps "${a.flowName.replace(/\n/g, ' ')}" were not loaded: export the test from the studio to include them`;
    case 'api': return apiCode(a, p, fillValue);
    case 'mcp': return `// MCP tool step: ${oneLineComment(`${a.tool} on ${a.server} ${a.arguments ?? '{}'}`)} (runs in healwright: "healwright run --mcp healwright.mcp.json")`;
    case 'snapshot': {
      // Playwright Test keeps its own baselines (<spec>-snapshots/), created by the first run with --update-snapshots.
      const opts = [
        `maxDiffPixelRatio: ${a.maxDiffRatio ?? 0.001}`,
        ...(a.colorThreshold !== undefined ? [`threshold: ${a.colorThreshold}`] : []),
        ...(a.fullPage && !a.target ? ['fullPage: true'] : []),
        ...(a.masks?.length ? [`mask: [${a.masks.map((m) => targetCode(p, m)).join(', ')}]`] : []),
      ].join(', ');
      return `await expect(${a.target ? loc(p, a.target) : p}).toHaveScreenshot(${q(snapshotFile(a))}, { ${opts} });`;
    }
  }
  return `// unsupported step ${comment((a as Action).type)}`;
}

/** Emitted once into specs with swipe steps: a real touch drag (Chromium CDP), else synthetic touch events. */
const SWIPE_HELPER = [
  '/** Touch swipe from the element\'s centre (or the screen centre) by `distance` px. */',
  "async function swipe(page: Page, target: Locator | null, direction: 'up' | 'down' | 'left' | 'right', distance: number) {",
  '  const vp = page.viewportSize()!;',
  '  const box = target ? await target.boundingBox() : null;',
  '  const from = box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : { x: vp.width / 2, y: vp.height / 2 };',
  "  const to = { x: from.x + (direction === 'left' ? -distance : direction === 'right' ? distance : 0), y: from.y + (direction === 'up' ? -distance : direction === 'down' ? distance : 0) };",
  '  const steps = 15;',
  "  if (page.context().browser()?.browserType().name() === 'chromium') {",
  '    const cdp = await page.context().newCDPSession(page);',
  "    const pt = (x: number, y: number) => [{ x: Math.round(x), y: Math.round(y), id: 1 }];",
  "    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt(from.x, from.y) });",
  '    for (let i = 1; i <= steps; i++) {',
  "      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pt(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps) });",
  '      await page.waitForTimeout(16);',
  '    }',
  '    await page.waitForTimeout(120); // hold still before lifting, so no fling swallows the next tap',
  "    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pt(to.x, to.y) });",
  "    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });",
  '    await cdp.detach();',
  '    return;',
  '  }',
  '  await page.mouse.move(from.x, from.y);',
  '  await page.mouse.down();',
  '  await page.mouse.move(to.x, to.y, { steps });',
  '  await page.mouse.up();',
  '}',
];

/**
 * An API step as Playwright code: request through the page's context (shared
 * cookies), then expect() per check. Secrets become process.env reads and
 * extracted values become constants that later steps can use.
 */
function apiCode(a: Extract<Action, { type: 'api' }>, p: string, fillValue: (v: string) => string): string {
  const n = a.id.replace(/\W/g, '').slice(-6);
  const res = `res${n}`;
  // ${secret.NAME} -> process.env.NAME; ${var} handled like fill values (testData or extracted constants)
  const str = (v: string) => {
    const withSecrets = v.replace(/\$\{secret\.(\w+)\}/g, (_m, name) => `\u0000${name}\u0000`);
    let out = fillValue(withSecrets);
    if (!out.includes('\u0000')) return out;
    if (out.startsWith("'")) out = '`' + out.slice(1, -1).replace(/\\'/g, "'").replace(/`/g, '\\`') + '`';
    return out.replace(/\u0000(\w+)\u0000/g, (_m, name) => `\${process.env.${name} ?? ''}`);
  };
  const r = a.request;
  const opts: string[] = [`method: ${q(r.method)}`];
  const headers = Object.entries(r.headers ?? {}).filter(([k]) => k.trim());
  const jsonBody = !!r.body && !['GET', 'HEAD'].includes(r.method) && (r.bodyType === 'json' || (!r.bodyType && /^\s*[[{]/.test(r.body)));
  if (jsonBody && !headers.some(([k]) => k.toLowerCase() === 'content-type')) headers.push(['content-type', 'application/json']);
  if (headers.length) opts.push(`headers: { ${headers.map(([k, v]) => `${q(k)}: ${str(v)}`).join(', ')} }`);
  if (r.body && !['GET', 'HEAD'].includes(r.method)) {
    const isForm = r.bodyType === 'form';
    opts.push(isForm ? `form: Object.fromEntries(new URLSearchParams(${str(r.body)}))` : `data: ${str(r.body)}`);
  }
  const lines = [`const ${res} = await ${p}.request.fetch(${str(r.url)}, { ${opts.join(', ')} });`];
  const needsJson = a.asserts.some((c) => c.kind === 'json') || (a.extract ?? []).some((x) => x.from === 'json');
  if (needsJson) lines.push(`const ${res}Json = await ${res}.json();`);
  const needsBody = a.asserts.some((c) => c.kind === 'body') || (a.extract ?? []).some((x) => x.from === 'body');
  if (needsBody) lines.push(`const ${res}Body = await ${res}.text();`);
  const subject = (c: { kind: string; path?: string }) => {
    switch (c.kind) {
      case 'status': return `${res}.status()`;
      case 'header': return `${res}.headers()[${q((c.path ?? '').toLowerCase())}]`;
      case 'body': return `${res}Body`;
      case 'json': return `${res}Json${jsPath(c.path)}`;
      default: return null;
    }
  };
  const lit = (v?: string) => { try { return JSON.stringify(JSON.parse(v ?? '')); } catch { return q(v ?? ''); } };
  for (const c of a.asserts) {
    const s = subject(c);
    if (!s) { lines.push(`// response time check (${c.op} ${c.expected} ms) is not exported`); continue; }
    switch (c.op) {
      case 'equals': lines.push(`expect(${s}).toEqual(${lit(c.expected)});`); break;
      case 'notEquals': lines.push(`expect(${s}).not.toEqual(${lit(c.expected)});`); break;
      case 'contains': lines.push(`expect(${s}).toContain(${lit(c.expected)});`); break;
      case 'notContains': lines.push(`expect(${s}).not.toContain(${lit(c.expected)});`); break;
      case 'matches': lines.push(`expect(String(${s})).toMatch(${re(c.expected ?? '')});`); break;
      case 'exists': lines.push(`expect(${s}).toBeDefined();`); break;
      case 'notExists': lines.push(`expect(${s}).toBeUndefined();`); break;
      case 'lessThan': lines.push(`expect(Number(${s})).toBeLessThan(${Number(c.expected)});`); break;
      case 'greaterThan': lines.push(`expect(Number(${s})).toBeGreaterThan(${Number(c.expected)});`); break;
      case 'length': lines.push(`expect(${s}).toHaveLength(${Number(c.expected)});`); break;
    }
  }
  if (!a.asserts.length) lines.push(`expect(${res}.status()).toBeLessThan(400);`);
  for (const x of a.extract ?? []) {
    const s = x.from === 'status' ? `${res}.status()` : subject({ kind: x.from, path: x.path });
    lines.push(`const ${safeIdent(x.variable)} = String(${s});`);
  }
  return lines.join('\n  ');
}

/** "data.items[0].id" -> "?.data?.items?.[0]?.id" */
function jsPath(path?: string): string {
  const p = (path ?? '').trim().replace(/^\$\.?/, '');
  if (!p) return '';
  const out: string[] = [];
  const rx = /\[(\d+)\]|\[\s*['"]([^'"]*)['"]\s*\]|([^.[\]]+)/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(p))) out.push(m[1] !== undefined ? `?.[${m[1]}]` : m[2] !== undefined ? `?.[${q(m[2])}]` : /^[A-Za-z_$][\w$]*$/.test(m[3]) ? `?.${m[3]}` : `?.[${q(m[3])}]`);
  return out.join('');
}

const safeIdent = (v: string) => v.replace(/\W/g, '_');

/** File name of a snapshot step's screenshot in generated specs: readable and stable across renames of other steps. */
export function snapshotFile(a: Pick<Action, 'id' | 'name'>): string {
  const base = (a.name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  return `${base ? base + '-' : ''}${a.id.replace(/[^\w-]/g, '').slice(-8)}.png`;
}

export function assertionCode(as: Assertion, p: string, l?: string, text: (v: string) => string = q): string {
  const not = as.negate ? '.not' : '';
  const exp = (v?: string) => (as.regex ? re(v ?? '') : text(v ?? ''));
  switch (as.kind) {
    case 'url': return `await expect(${p})${not}.toHaveURL(${exp(as.expected)});`;
    case 'title': return `await expect(${p})${not}.toHaveTitle(${exp(as.expected)});`;
    case 'visible': return `await expect(${l})${not}.toBeVisible();`;
    case 'hidden': return `await expect(${l})${not}.toBeHidden();`;
    case 'enabled': return `await expect(${l})${not}.toBeEnabled();`;
    case 'disabled': return `await expect(${l})${not}.toBeDisabled();`;
    case 'checked': return `await expect(${l})${not}.toBeChecked();`;
    case 'containsText': return `await expect(${l})${not}.toContainText(${exp(as.expected)});`;
    case 'hasText': return `await expect(${l})${not}.toHaveText(${exp(as.expected)});`;
    case 'value': return `await expect(${l})${not}.toHaveValue(${exp(as.expected)});`;
    case 'attribute': return `await expect(${l})${not}.toHaveAttribute(${q(as.attribute ?? '')}, ${exp(as.expected)});`;
    case 'count': return `await expect(${l})${not}.toHaveCount(${jsInt(as.expected ?? 0)});`;
  }
}

function targetsOf(a: Action): ElementTarget[] {
  const out: ElementTarget[] = [];
  if (a.target) out.push(a.target);
  if (a.type === 'dragTo') out.push(a.destination);
  return out;
}

function targetCode(alias: string, t: ElementTarget) {
  const sel = t.selectors[0];
  const root = frameRootCode(alias, t.framePath);
  return sel ? locatorCode(root, sel) : `${root}.locator(${q(String(t.tagName ?? '*').toLowerCase())})`;
}

function varNameFor(t: ElementTarget): string {
  const words = (t.accessibleName || t.text || t.attributes?.placeholder || t.attributes?.name || t.tagName)
    .replace(/[^a-zA-Z0-9 ]+/g, ' ').trim().split(/\s+/).slice(0, 3);
  const role = (t.role || t.tagName).toLowerCase();
  const suffix = { button: 'Button', link: 'Link', textbox: 'Input', checkbox: 'Checkbox', radio: 'Radio', combobox: 'Select', heading: 'Heading' }[role] ?? '';
  const camel = words.map((w, i) => (i === 0 ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1).toLowerCase())).join('') || 'element';
  const base = /^[a-z_]/i.test(camel) ? camel : 'el' + camel;
  return base.toLowerCase().endsWith(suffix.toLowerCase()) ? base : base + suffix;
}

const safeKey = (k: string) => k.replace(/\W/g, '_').replace(/^(?=\d)/, '_');
/** Test-data env vars are prefixed so they never collide with OS variables such as USER or PATH. */
const envName = (k: string) => 'TEST_' + k.replace(/([a-z])([A-Z])/g, '$1_$2').replace(/\W+/g, '_').toUpperCase();

/** Text safe inside a // comment of generated code. */
const oneLineComment = (s: string) => s.replace(/[\r\n\u2028\u2029]+/g, ' ').slice(0, 300);
