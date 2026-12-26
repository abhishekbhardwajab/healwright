import type { WdLocator } from '../webdriver-locators.js';
import { frameRootCode, jsString, locatorCode } from '../../selectors/locator.js';
import { stepsDoc, what } from './java.js';
import { appLocator, backupTarget, cucumberExpression, elementWords, Names, pageClassWords, parameterNames, paramsOf, stepsClassWords, webLocator } from './printer.js';
import { camel, pascalWords } from './words.js';
import type { ElementTarget } from '../../model/actions.js';
import type { Arg, Op, ProjectElement, ProjectFramework, ProjectPlan } from './types.js';

const s = jsString;
const RESERVED = 'break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static await async implements interface package private protected public arguments eval table'.split(' ');

/** TypeScript: step definitions (cucumber-js) and locators. Returns path -> content, below src/. */
export function printTypeScript(plan: ProjectPlan, framework: ProjectFramework): Record<string, string> {
  const out: Record<string, string> = {};
  const ref = new Map<number, string>();
  const files = new Map<string, string>();
  for (const page of plan.pages) {
    const w = pageClassWords(page.name);
    const cls = pascalWords(w);
    files.set(cls, w.join('-'));
    const names = new Names();
    const lines: string[] = [];
    let group = '';
    for (const e of page.elements) {
      const name = names.take(camel(elementWords(e)));
      ref.set(e.id, `${cls}.${name}`);
      if (page.name === 'All' && e.page !== group) { group = e.page; lines.push(...(lines.length ? [''] : []), `  // ---- ${group === 'Shared' ? 'On several pages' : group === 'App' ? 'App' : `${group} page`}`); }
      lines.push(`  ${name}: element(${s(e.phrase)}, ${locator(e, framework)},`);
    }
    const body = lines.join('\n');
    const imports = [...(/\bBy\./.test(body) ? ["import { By } from 'selenium-webdriver';"] : []), "import { element } from '../support/element';"];
    out[`pages/${w.join('-')}.ts`] = `${imports.join('\n')}\n\n/** ${what(page.name)} Change a locator here and every step that uses it follows. */\nexport const ${cls} = {\n${body}\n};\n`;
  }
  for (const file of plan.stepFiles) {
    const defs = plan.steps.filter((d) => d.file === file);
    const body = defs.map((d) => {
      const ident = parameterNames(d.parts, RESERVED, camel);
      const params = ['this: World', ...paramsOf(d.parts).map((p) => `${ident.get(p.name)}: ${p.type === 'text' ? 'string' : 'number'}`), ...(d.table ? ['table: DataTable'] : [])];
      const kind = d.kind === 'given' ? 'Given' : d.kind === 'then' ? 'Then' : 'When';
      return [`${kind}(${s(cucumberExpression(d.parts))}, async function (${params.join(', ')}) {`, ...calls(d.ops, ref, ident, 1), '});'].join('\n');
    }).join('\n\n');
    const kinds = ['Given', 'When', 'Then'].filter((k) => new RegExp(`^${k}\\(`, 'm').test(body));
    const pages = [...files].filter(([cls]) => new RegExp(`\\b${cls}\\.`).test(body));
    const imports = [
      `import { ${[...(/table: DataTable/.test(body) ? ['type DataTable'] : []), ...kinds].join(', ')} } from '@cucumber/cucumber';`,
      ...pages.map(([cls, f]) => `import { ${cls} } from '../pages/${f}';`), "import type { World } from '../support/world';",
    ];
    out[`steps/${stepsClassWords(file).join('-')}.ts`] = `${imports.join('\n')}\n\n// ${stepsDoc(file)}\n\n${body}\n`;
  }
  return out;
}

function locator(e: ProjectElement, fw: ProjectFramework): string {
  if (e.platform !== 'web') {
    // WebdriverIO's way of writing a strategy.
    const by = (l: { using: string; value: string }) => s(l.using === 'accessibility id' ? `~${l.value}` : l.using === '-android uiautomator' ? `android=${l.value}` : l.using === 'xpath' && /^[/(]/.test(l.value) ? l.value : `${l.using}:${l.value}`);
    const l = appLocator(e);
    return `${by(l)})${l.backup ? `.backedUpBy(${by(l.backup)})` : ''}`;
  }
  if (fw === 'playwright') {
    const root = frameRootCode('page', e.target.framePath);
    const code = (t: ElementTarget) => `(page) => ${t.selectors[0] ? locatorCode(root, t.selectors[0]) : `${root}.locator(${s(String(t.tagName ?? '*').toLowerCase())})`}`;
    const backup = backupTarget(e.target);
    return `${code(e.target)})${backup ? `.backedUpBy(${code(backup)})` : ''}`;
  }
  const l = webLocator(e);
  const by = fw === 'selenium' ? (w: WdLocator) => `${w.using === 'xpath' ? 'By.xpath' : 'By.css'}(${s(w.value)})` : (w: WdLocator) => s(w.using === 'xpath' && !/^[/(]/.test(w.value) ? `xpath:${w.value}` : w.value);
  return `${by(l.main)})${l.main.index !== undefined ? `.number(${l.main.index})` : ''}${l.shadow ? '.inShadowDom()' : ''}${l.frames.length ? `.inFrame(${l.frames.map(by).join(', ')})` : ''}${l.backup ? `.backedUpBy(${by(l.backup)})` : ''}`;
}

function calls(ops: Op[], ref: Map<number, string>, ident: Map<string, string>, depth: number): string[] {
  const pad = '  '.repeat(depth);
  const text = (v: string) => (v.includes('${') ? `this.data.resolve(${s(v)})` : s(v));
  const arg = (a: Arg): string => {
    if ('el' in a) return ref.get(a.el)!;
    if ('param' in a) return `this.data.text(${ident.get(a.param)})`;
    if ('num' in a) return ident.get(a.num)!;
    if ('secret' in a) return `this.data.secret(${'param' in a.secret ? ident.get(a.secret.param) : s(a.secret.raw)})`;
    if ('text' in a) return text(a.text);
    if ('raw' in a) return s(a.raw);
    if ('int' in a) return String(a.int);
    if ('bool' in a) return String(a.bool);
    return `[${a.list.map(text).join(', ')}]`;
  };
  return ops.flatMap((o) => {
    if (o.on === 'data') return [o.fn === 'fromTable' ? `${pad}this.data.fromTable(table.raw());` : `${pad}this.data.${o.fn}(${o.args.map(arg).join(', ')});`];
    const args = o.args.map(arg);
    if (!o.body) return [`${pad}await this.${o.on}.${o.fn}(${args.join(', ')});`];
    return [`${pad}await this.${o.on}.${o.fn}(${[...args, 'async () => {'].join(', ')}`, ...calls(o.body, ref, ident, depth + 1), `${pad}});`];
  });
}
