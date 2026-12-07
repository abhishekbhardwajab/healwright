import type { Action, ElementTarget, SelectorCandidate, TestCase } from '../model/actions.js';
import { describeAction } from '../model/actions.js';
import { toW3c } from './uia.js';
import { desktopCapabilities } from './app.js';
import { webdriverKeys } from './keys.js';

/**
 * Export a Windows desktop test as a WebdriverIO spec for the Appium Windows
 * driver (or WinAppDriver), so a recorded flow can live in a team's own repo
 * like the Playwright export does for web tests. Pure function.
 */
export interface DesktopCodegenOptions {
  stepComments?: boolean;
  fallbackComments?: boolean;
}

/** JS string literal; private-use WebDriver key characters are written as \uXXXX escapes. */
const q = (s: string) => "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`) + "'";

/** WebdriverIO selector string: "~id" for AutomationId, XPath for everything else. */
export function wdioSelector(sel: SelectorCandidate): string {
  const { using, value } = toW3c(sel);
  let base: string;
  switch (using) {
    case 'accessibility id': base = `~${value}`; break;
    case 'name': base = `//*[@Name=${xpathLit(value)}]`; break;
    case 'class name': base = `//*[@ClassName=${xpathLit(value)}]`; break;
    case 'tag name': base = `//${value}`; break;
    default: base = value;
  }
  return base;
}
const xpathLit = (s: string) => (s.includes('"') ? `'${s}'` : `"${s}"`);

function elementExpr(t: ElementTarget): string {
  const sel = t.selectors[0];
  if (!sel) return `$('//*') /* no locator recorded */`;
  const scope = sel.parent ? `${elementExpr({ ...t, selectors: [sel.parent] })}.` : '';
  const s = q(wdioSelector(sel));
  return sel.options?.nth !== undefined ? `${scope}$$(${s})[${sel.options.nth}]` : `${scope}$(${s})`;
}

export function generateDesktopTest(test: Pick<TestCase, 'name' | 'actions' | 'variables' | 'app'>, opts: DesktopCodegenOptions = {}): string {
  const o = { stepComments: true, fallbackComments: false, ...opts };
  const lines: string[] = [];
  const out = (s = '') => lines.push(s ? '    ' + s : '');
  const caps = test.app ? desktopCapabilities(test.app) : { platformName: 'Windows', 'appium:automationName': 'Windows' };
  const shown = Object.fromEntries(Object.entries(caps).filter(([k]) => !k.startsWith('healwright:') && k !== 'deviceName').map(([k, v]) => [k.includes(':') || k === 'platformName' ? k : `appium:${k}`, v]));
  const vars = Object.keys(test.variables ?? {});

  lines.push('// WebdriverIO spec for a Windows desktop app (Appium Windows driver or WinAppDriver).');
  lines.push('// Capabilities for wdio.conf.ts:');
  for (const l of JSON.stringify(shown, null, 2).split('\n')) lines.push(`//   ${l}`);
  lines.push(`import { $, $$, browser, expect } from '@wdio/globals';`);
  lines.push('');
  if (vars.length) {
    lines.push('const testData = {');
    for (const v of vars) lines.push(`  ${/^[A-Za-z_$][\w$]*$/.test(v) ? v : q(v)}: process.env.${v.replace(/\W/g, '_').toUpperCase()} ?? ${q(test.variables[v])},`);
    lines.push('};');
    lines.push('');
  }
  const value = (v: string) => {
    if (!/\$\{[\w.]+\}/.test(v)) return q(v);
    return '`' + v.replace(/`/g, '\\`').replace(/\$\{([\w.]+)\}/g, (_m, n) => (vars.includes(n) ? `\${testData.${n}}` : `\\\${${n}}`)) + '`';
  };

  lines.push(`describe(${q(test.name || 'Desktop flow')}, () => {`);
  lines.push(`  it(${q(test.name || 'Recorded flow')}, async () => {`);
  for (const a of test.actions.filter((x) => !x.disabled)) {
    if (o.stepComments) out(`// ${(a.name || describeAction(a)).replace(/\n/g, ' ')}`);
    for (const l of stepCode(a, value)) out(l);
    if (o.fallbackComments && a.target) for (const s of a.target.selectors.slice(1)) out(`//   fallback: $(${q(wdioSelector(s))})`);
  }
  lines.push('  });');
  lines.push('});');
  return lines.join('\n') + '\n';
}

function stepCode(a: Action, value: (v: string) => string): string[] {
  const el = a.target ? elementExpr(a.target) : '';
  switch (a.type) {
    case 'click': return [`await ${el}.click();`];
    case 'dblclick': return [`await ${el}.doubleClick();`];
    case 'rightClick': return [`await ${el}.click({ button: 'right' });`];
    case 'hover': return [`await ${el}.moveTo();`];
    case 'fill': return [`await ${el}.setValue(${a.secretVariable ? `process.env.${a.secretVariable} ?? ''` : value(a.value)});`];
    case 'clear': return [`await ${el}.clearValue();`];
    case 'press': return a.target ? [`await ${el}.addValue(${q(webdriverKeys(a.key))});`] : [`await browser.keys(${q(webdriverKeys(a.key))});`];
    case 'select': return [`await ${el}.click();`, `await $(${q(`//*[@Name=${xpathLit((a.labels ?? a.values)[0] ?? '')}]`)}).click();`];
    case 'check': return [`if (!(await ${el}.isSelected())) await ${el}.click();`];
    case 'uncheck': return [`if (await ${el}.isSelected()) await ${el}.click();`];
    case 'dragTo': return [`await ${el}.dragAndDrop(${elementExpr(a.destination)});`];
    case 'wait':
      if (a.wait === 'timeout') return [`await browser.pause(${a.ms ?? 1000});`];
      if (a.wait === 'elementVisible' && a.target) return [`await ${el}.waitForDisplayed();`];
      if (a.wait === 'elementHidden' && a.target) return [`await ${el}.waitForDisplayed({ reverse: true });`];
      return [];
    case 'switchTab': return [`await browser.switchWindow(${q(a.metadata.title ?? '')});`];
    case 'closeTab': return [`await browser.closeWindow();`];
    case 'assert': {
      const as = a.assertion;
      const exp = as.regex ? `new RegExp(${q(as.expected ?? '')})` : value(as.expected ?? '');
      const not = as.negate ? '.not' : '';
      switch (as.kind) {
        case 'title': return [`await expect(browser)${not}.toHaveTitle(${exp});`];
        case 'visible': return [`await expect(${el})${not}.toBeDisplayed();`];
        case 'hidden': return [`await expect(${el})${as.negate ? '' : '.not'}.toBeDisplayed();`];
        case 'enabled': return [`await expect(${el})${not}.toBeEnabled();`];
        case 'disabled': return [`await expect(${el})${not}.toBeDisabled();`];
        case 'checked': return [`await expect(${el})${not}.toBeSelected();`];
        case 'hasText': return [`await expect(${el})${not}.toHaveText(${exp});`];
        case 'containsText': return [`await expect(${el})${not}.toHaveText(${as.regex ? exp : `expect.stringContaining(${exp})`});`];
        case 'value': return [`await expect(${el})${not}.toHaveAttribute('Value.Value', ${exp});`];
        case 'attribute': return [`await expect(${el})${not}.toHaveAttribute(${q(as.attribute ?? '')}, ${exp});`];
        case 'count': return [`await expect($$(${q(a.target ? wdioSelector(a.target.selectors[0]) : '//*')}))${not}.toBeElementsArrayOfSize(${Number(as.expected ?? 0)});`];
        case 'url': return [`// URL assertions do not apply to desktop apps`];
      }
      return [];
    }
    default: return [`// "${a.type}" has no desktop equivalent`];
  }
}
