import type { WdLocator } from '../webdriver-locators.js';
import { locatorWith, playwrightJavaLang } from '../export/playwright-langs.js';
import { appLocator, backupTarget, cucumberExpression, elementWords, methodWords, Names, pageClassWords, parameterNames, paramsOf, stepsClassWords, webLocator } from './printer.js';
import { camel, pascalWords, snake } from './words.js';
import type { Arg, Op, ProjectElement, ProjectFramework, ProjectPlan } from './types.js';

const s = (v: string) => JSON.stringify(v).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const RESERVED = 'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while true false null var record yield ui data api table'.split(' ');

/** Java: step definitions (Cucumber-JVM) and locators. Returns path -> content, below src/test/java/<package>. */
export function printJava(plan: ProjectPlan, framework: ProjectFramework, pkg: string): Record<string, string> {
  const out: Record<string, string> = {};
  const ref = new Map<number, string>();
  for (const page of plan.pages) {
    const cls = pascalWords(pageClassWords(page.name));
    const names = new Names();
    const lines: string[] = [];
    let group = '';
    for (const e of page.elements) {
      const name = names.take(snake(elementWords(e)).toUpperCase());
      ref.set(e.id, `${cls}.${name}`);
      if (page.name === 'All' && e.page !== group) { group = e.page; lines.push(...(lines.length ? [''] : []), `    // ---- ${group === 'Shared' ? 'On several pages' : group === 'App' ? 'App' : `${group} page`}`); }
      lines.push(`    public static final Element ${name} = Element.of(${s(e.phrase)}, ${locator(e, framework)};`);
    }
    const body = lines.join('\n');
    const imports = [`${pkg}.support.Element`,
      ...(framework === 'playwright' ? [...(/new Page\./.test(body) ? ['com.microsoft.playwright.Page'] : []), ...(/new Locator\./.test(body) ? ['com.microsoft.playwright.Locator'] : []), ...(/new FrameLocator\./.test(body) ? ['com.microsoft.playwright.FrameLocator'] : []), ...(/AriaRole\./.test(body) ? ['com.microsoft.playwright.options.AriaRole'] : [])] : []),
      ...(/\bBy\./.test(body) ? ['org.openqa.selenium.By'] : []), ...(/\bAppiumBy\./.test(body) ? ['io.appium.java_client.AppiumBy'] : [])].sort();
    out[`pages/${cls}.java`] = `package ${pkg}.pages;\n\n${imports.map((i) => `import ${i};`).join('\n')}\n\n/** ${what(page.name)} Change a locator here and every step that uses it follows. */\npublic final class ${cls} {\n    private ${cls}() {\n    }\n\n${body}\n}\n`;
  }
  const methods = new Names(RESERVED);
  for (const file of plan.stepFiles) {
    const cls = pascalWords(stepsClassWords(file));
    const defs = plan.steps.filter((d) => d.file === file);
    const blocks = defs.map((d) => {
      const ident = parameterNames(d.parts, RESERVED, camel);
      const params = [...paramsOf(d.parts).map((p) => `${p.type === 'text' ? 'String' : 'int'} ${ident.get(p.name)}`), ...(d.table ? ['DataTable table'] : [])];
      const kind = d.kind === 'given' ? 'Given' : d.kind === 'then' ? 'Then' : 'When';
      return [`    @${kind}(${s(cucumberExpression(d.parts))})`, `    public void ${methods.take(camel(methodWords(d)))}(${params.join(', ')}) {`, ...calls(d.ops, ref, ident, 2), '    }'].join('\n');
    });
    const body = blocks.join('\n\n');
    const uses = { ui: /\bui\./.test(body), data: /\bdata\./.test(body), api: /\bapi\./.test(body) };
    const deps = [...(uses.ui ? [['Ui', 'ui']] : []), ...(uses.data ? [['TestData', 'data']] : []), ...(uses.api ? [['Api', 'api']] : [])];
    const annotations = [...new Set([...body.matchAll(/^ {4}@(Given|When|Then)\(/gm)].map((m) => m[1]))].sort();
    const imports = [
      ...annotations.map((a) => `io.cucumber.java.en.${a}`), ...(/DataTable table/.test(body) ? ['io.cucumber.datatable.DataTable'] : []), ...(/\bList\.of\(/.test(body) ? ['java.util.List'] : []),
      ...[...new Set([...body.matchAll(/\b([A-Z]\w*)\.[A-Z][A-Z0-9_]*\b/g)].map((m) => m[1]))].filter((c) => plan.pages.some((p) => pascalWords(pageClassWords(p.name)) === c)).map((c) => `${pkg}.pages.${c}`),
      ...deps.map(([t]) => `${pkg}.support.${t}`),
    ].sort();
    out[`steps/${cls}.java`] = `package ${pkg}.steps;\n\n${imports.map((i) => `import ${i};`).join('\n')}\n\n/** ${stepsDoc(file)} */\npublic class ${cls} {\n${deps.map(([t, n]) => `    private final ${t} ${n};`).join('\n')}\n\n    public ${cls}(${deps.map(([t, n]) => `${t} ${n}`).join(', ')}) {\n${deps.map(([, n]) => `        this.${n} = ${n};`).join('\n')}\n    }\n\n${body}\n}\n`;
  }
  return out;
}

export const what = (page: string) => (page === 'All' ? 'Every element the tests use, grouped by page.' : page === 'Shared' ? 'Elements that appear on more than one page.' : page === 'App' ? 'Elements of the app.' : `Elements of the ${page} page.`);
export const stepsDoc = (file: string) => (file === 'All' ? 'What each sentence in the feature file does.' : file === 'Common' ? 'Steps that are not about one element: opening pages, tabs, dialogs, checks on the address.' : file === 'Shared' ? 'Reusable groups of steps, and steps on elements that appear on more than one page.' : file === 'App' ? 'Steps in the app.' : `Steps on the ${file} page.`);

function locator(e: ProjectElement, fw: ProjectFramework): string {
  if (e.platform !== 'web') {
    const by = (l: { using: string; value: string }) => `${{ 'accessibility id': 'AppiumBy.accessibilityId', id: 'AppiumBy.id', xpath: 'By.xpath', 'class name': 'AppiumBy.className', name: 'AppiumBy.name', '-android uiautomator': 'AppiumBy.androidUIAutomator', '-ios predicate string': 'AppiumBy.iOSNsPredicateString' }[l.using] ?? 'By.xpath'}(${s(l.value)})`;
    const l = appLocator(e);
    return `${by(l)})${l.backup ? `.backedUpBy(${by(l.backup)})` : ''}`;
  }
  if (fw === 'playwright') {
    const backup = backupTarget(e.target);
    return `page -> ${locatorWith(playwrightJavaLang, 'page', e.target)})${backup ? `.backedUpBy(page -> ${locatorWith(playwrightJavaLang, 'page', backup)})` : ''}`;
  }
  const l = webLocator(e);
  const by = (w: WdLocator) => `${w.using === 'xpath' ? 'By.xpath' : 'By.cssSelector'}(${s(w.value)})`;
  return `${by(l.main)})${l.main.index !== undefined ? `.number(${l.main.index})` : ''}${l.shadow ? '.inShadowDom()' : ''}${l.frames.length ? `.inFrame(${l.frames.map(by).join(', ')})` : ''}${l.backup ? `.backedUpBy(${by(l.backup)})` : ''}`;
}

function calls(ops: Op[], ref: Map<number, string>, ident: Map<string, string>, depth: number): string[] {
  const pad = '    '.repeat(depth);
  const text = (v: string) => (v.includes('${') ? `data.resolve(${s(v)})` : s(v));
  const arg = (a: Arg): string => {
    if ('el' in a) return ref.get(a.el)!;
    if ('param' in a) return `data.text(${ident.get(a.param)})`;
    if ('num' in a) return ident.get(a.num)!;
    if ('secret' in a) return `data.secret(${'param' in a.secret ? ident.get(a.secret.param) : s(a.secret.raw)})`;
    if ('text' in a) return text(a.text);
    if ('raw' in a) return s(a.raw);
    if ('int' in a) return String(a.int);
    if ('bool' in a) return String(a.bool);
    return `List.of(${a.list.map(text).join(', ')})`;
  };
  return ops.flatMap((o) => {
    if (o.on === 'data' && o.fn === 'fromTable') return [`${pad}data.fromTable(table.asMap());`];
    const args = o.args.map(arg);
    if (!o.body) return [`${pad}${o.on}.${o.fn}(${args.join(', ')});`];
    return [`${pad}${o.on}.${o.fn}(${[...args, '() -> {'].join(', ')}`, ...calls(o.body, ref, ident, depth + 1), `${pad}});`];
  });
}
