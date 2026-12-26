import type { WdLocator } from '../webdriver-locators.js';
import { locatorWith, playwrightPyLang } from '../export/playwright-langs.js';
import { stepsDoc, what } from './java.js';
import { appLocator, backupTarget, elementWords, methodWords, Names, pageClassWords, parameterNames, paramsOf, parsePattern, stepsClassWords, webLocator } from './printer.js';
import { pascalWords, snake, words } from './words.js';
import type { Arg, Op, ProjectElement, ProjectFramework, ProjectPlan } from './types.js';

const s = (v: string) => JSON.stringify(v).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const RESERVED = 'false none true and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case type print list dict set str int id input open step context self'.split(' ');
const fnName = (camelName: string) => snake(words(camelName));

/** Python: step definitions (behave) and locators. Returns path -> content, from the project's folder. */
export function printPython(plan: ProjectPlan, framework: ProjectFramework): Record<string, string> {
  const out: Record<string, string> = {};
  const ref = new Map<number, string>();
  const files = new Map<string, string>();
  for (const page of plan.pages) {
    const w = pageClassWords(page.name);
    const cls = pascalWords(w);
    files.set(cls, w.join('_'));
    const names = new Names();
    const lines: string[] = [];
    let group = '';
    for (const e of page.elements) {
      const name = names.take(snake(elementWords(e)).toUpperCase());
      ref.set(e.id, `${cls}.${name}`);
      if (page.name === 'All' && e.page !== group) { group = e.page; lines.push(...(lines.length ? [''] : []), `    # ---- ${group === 'Shared' ? 'On several pages' : group === 'App' ? 'App' : `${group} page`}`); }
      lines.push(`    ${name} = element(${s(e.phrase)}, ${locator(e, framework)}`);
    }
    const body = lines.join('\n');
    const imports = [...(/\bAppiumBy\./.test(body) ? ['from appium.webdriver.common.appiumby import AppiumBy'] : []), ...(/\bBy\./.test(body) ? ['from selenium.webdriver.common.by import By'] : [])];
    out[`pages/${w.join('_')}.py`] = `${[...imports, ...(imports.length ? [''] : []), 'from support.element import element'].join('\n')}\n\n\nclass ${cls}:\n    """${what(page.name)} Change a locator here and every step that uses it follows."""\n\n${body}\n`;
  }
  const functions = new Names(RESERVED);
  for (const file of plan.stepFiles) {
    const defs = plan.steps.filter((d) => d.file === file);
    const body = defs.map((d) => {
      const ident = parameterNames(d.parts, RESERVED, snake);
      const params = ['context', ...paramsOf(d.parts).map((p) => ident.get(p.name)!)];
      return [`@step(${s(parsePattern(d.parts, (n) => ident.get(n)!))})`, `def ${functions.take(snake(methodWords(d)))}(${params.join(', ')}):`, ...calls(d.ops, ref, ident, 1)].join('\n');
    }).join('\n\n\n');
    const pages = [...files].filter(([cls]) => new RegExp(`\\b${cls}\\.`).test(body));
    const imports = ['from behave import step', '', ...pages.map(([cls, f]) => `from pages.${f} import ${cls}`), 'import support.text  # noqa: F401  (quoted text in sentences)'];
    out[`features/steps/${stepsClassWords(file).join('_')}.py`] = `"""${stepsDoc(file)}"""\n${imports.join('\n')}\n\n\n${body}\n`;
  }
  return out;
}

function locator(e: ProjectElement, fw: ProjectFramework): string {
  if (e.platform !== 'web') {
    const by = (l: { using: string; value: string }) => `${{ 'accessibility id': 'AppiumBy.ACCESSIBILITY_ID', id: 'AppiumBy.ID', xpath: 'AppiumBy.XPATH', 'class name': 'AppiumBy.CLASS_NAME', name: 'AppiumBy.NAME', '-android uiautomator': 'AppiumBy.ANDROID_UIAUTOMATOR', '-ios predicate string': 'AppiumBy.IOS_PREDICATE' }[l.using] ?? 'AppiumBy.XPATH'}, ${s(l.value)}`;
    const l = appLocator(e);
    return `${by(l)})${l.backup ? `.backed_up_by(${by(l.backup)})` : ''}`;
  }
  if (fw === 'playwright') {
    const backup = backupTarget(e.target);
    return `lambda page: ${locatorWith(playwrightPyLang, 'page', e.target)})${backup ? `.backed_up_by(lambda page: ${locatorWith(playwrightPyLang, 'page', backup)})` : ''}`;
  }
  const l = webLocator(e);
  const by = (w: WdLocator) => `${w.using === 'xpath' ? 'By.XPATH' : 'By.CSS_SELECTOR'}, ${s(w.value)}`;
  return `${by(l.main)})${l.main.index !== undefined ? `.number(${l.main.index})` : ''}${l.shadow ? '.in_shadow_dom()' : ''}${l.frames.length ? `.in_frame(${l.frames.map((f) => `(${by(f)})`).join(', ')})` : ''}${l.backup ? `.backed_up_by(${by(l.backup)})` : ''}`;
}

function calls(ops: Op[], ref: Map<number, string>, ident: Map<string, string>, depth: number): string[] {
  const pad = '    '.repeat(depth);
  const text = (v: string) => (v.includes('${') ? `context.data.resolve(${s(v)})` : s(v));
  const arg = (a: Arg): string => {
    if ('el' in a) return ref.get(a.el)!;
    if ('param' in a) return `context.data.text(${ident.get(a.param)})`;
    if ('num' in a) return ident.get(a.num)!;
    if ('secret' in a) return `context.data.secret(${'param' in a.secret ? ident.get(a.secret.param) : s(a.secret.raw)})`;
    if ('text' in a) return text(a.text);
    if ('raw' in a) return s(a.raw);
    if ('int' in a) return String(a.int);
    if ('bool' in a) return a.bool ? 'True' : 'False';
    return `[${a.list.map(text).join(', ')}]`;
  };
  return ops.flatMap((o) => {
    if (o.on === 'data' && o.fn === 'fromTable') return [`${pad}context.data.from_table(context.table)`];
    const call = `context.${o.on}.${fnName(o.fn)}`;
    const args = o.args.map(arg).join(', ');
    if (!o.body) return [`${pad}${call}(${args})`];
    // Runs later: a function of its own. Runs now: a with block.
    if (o.fn === 'atTheEnd') return [`${pad}def clean_up():`, ...calls(o.body, ref, ident, depth + 1), '', `${pad}${call}(clean_up)`];
    return [`${pad}with ${call}(${args}):`, ...calls(o.body, ref, ident, depth + 1)];
  });
}
