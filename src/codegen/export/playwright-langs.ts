import type { Assertion, ElementTarget, SelectorCandidate } from '../../model/actions.js';
import { oneLine, type Dialect, type El, type FileContext, type KeySpec, type ValuePart } from './common.js';

/**
 * Playwright in Python, Java and C#. These keep the recorded locators as they
 * are (getByRole, getByLabel…), because every Playwright binding has them, so
 * nothing is approximated. Each dialect is created per export: it tracks
 * which tab (page variable) the current step runs in.
 */

/** A double-quoted string literal (valid in Python, Java and C#). */
const s = (v: string) => JSON.stringify(String(v ?? '')).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const int = (n: number) => Math.trunc(n) || 0;
const pageVar = (alias: string) => (/^page\d{0,4}$/.test(alias) ? alias : 'page');
/** Playwright key names are the same in every binding ("Control+A"). */
const keyName = (k: KeySpec) => [...k.modifiers, k.key === 'Space' ? ' ' : k.key].join('+');

type RootKind = 'Page' | 'Locator' | 'FrameLocator';

export interface Lang {
  /** Locator method call for one candidate, on a root of the given kind. */
  candidate(sel: SelectorCandidate, root: RootKind): string;
  filterHasText(t: string): string;
  nth(i: number): string;
  contentFrame: string;
}

export function locatorWith(lang: Lang, rootExpr: string, t: ElementTarget): string {
  let expr = rootExpr;
  let kind: RootKind = 'Page';
  const one = (sel: SelectorCandidate): void => {
    if (sel.parent) one(sel.parent);
    expr += lang.candidate(sel, kind);
    kind = 'Locator';
    if (sel.options?.hasText !== undefined) expr += lang.filterHasText(sel.options.hasText);
    if (sel.options?.nth !== undefined) expr += lang.nth(int(sel.options.nth));
  };
  for (const hop of t.framePath ?? []) {
    const sel = hop.selectors[0];
    if (sel) one(sel); else { expr += lang.candidate({ strategy: 'css', value: 'iframe', score: 0 }, kind); kind = 'Locator'; }
    expr += lang.contentFrame;
    kind = 'FrameLocator';
  }
  const sel = t.selectors[0] ?? { strategy: 'css', value: String(t.tagName || '*').toLowerCase(), score: 0 };
  one(sel);
  return expr;
}

const ROLE_ENUM = (role: string) => role.replace(/[^a-z]/gi, '').toUpperCase();
const ROLE_ENUM_CS = (role: string) => { const r = role.replace(/[^a-z]/gi, '').toLowerCase(); return r ? r[0].toUpperCase() + r.slice(1) : 'Generic'; };

// ---------------------------------------------------------------- Python
export const playwrightPyLang: Lang = {
  candidate(sel) {
    const o = sel.options ?? {};
    const exact = o.exact ? ', exact=True' : '';
    switch (sel.strategy) {
      case 'testid': return `.get_by_test_id(${s(sel.value)})`;
      case 'role': return `.get_by_role(${s(sel.value)}${o.name !== undefined ? `, name=${s(o.name)}` : ''}${exact})`;
      case 'label': return `.get_by_label(${s(sel.value)}${exact})`;
      case 'placeholder': return `.get_by_placeholder(${s(sel.value)}${exact})`;
      case 'alt': return `.get_by_alt_text(${s(sel.value)}${exact})`;
      case 'title': return `.get_by_title(${s(sel.value)}${exact})`;
      case 'text': return `.get_by_text(${s(sel.value)}${exact})`;
      case 'xpath': return `.locator(${s('xpath=' + sel.value)})`;
      default: return `.locator(${s(sel.value)})`;
    }
  },
  filterHasText: (t) => `.filter(has_text=${s(t)})`,
  nth: (i) => `.nth(${i})`,
  contentFrame: '.content_frame',
};

export function playwrightPython(): Dialect {
  let cur = 'page';
  const L = (el: El) => locatorWith(playwrightPyLang, pageVar(cur), el.target);
  const val = (parts: ValuePart[]) => parts.map((p) => ('lit' in p ? s(p.lit) : `os.environ.get(${s(p.env)}, ${s(p.fallback ?? '')})`)).join(' + ') || '""';
  return {
    recordedLocators: true,
    dialogBefore: true,
    indent: '    ',
    bodyDepth: 1,
    comment: (t) => (t ? `# ${oneLine(t)}` : ''),
    open(ctx: FileContext) {
      cur = 'page';
      return [
        `"""${oneLine(ctx.testName).replace(/"""/g, "'''").replace(/\\/g, '/')}: exported by healwright for Playwright (Python + pytest).`,
        '',
        `Run:   pip install pytest-playwright && playwright install chromium && pytest test_${ctx.fileBase.replace(/-/g, '_')}.py`,
        ...(ctx.secrets.length ? [`Secrets are read from environment variables: ${oneLine(ctx.secrets.join(', '))}`] : []),
        ...(ctx.variables.length ? [`Test data can be overridden with: ${ctx.variables.map((v) => v.env).join(', ')}`] : []),
        '"""',
        'import os',
        'import re',
        '',
        'import pytest',
        'from playwright.sync_api import Page, expect',
        '',
        '',
        '@pytest.fixture(scope="session")',
        'def browser_type_launch_args(browser_type_launch_args):',
        '    # CHROME_BIN: use an installed Chrome / Chromium instead of the one Playwright downloads.',
        '    if os.environ.get("CHROME_BIN"):',
        '        return {**browser_type_launch_args, "executable_path": os.environ["CHROME_BIN"]}',
        '    return browser_type_launch_args',
        '',
        '',
        'def new_page(context, before):',
        '    """The tab a step opened (waits for it)."""',
        '    for _ in range(100):',
        '        if len(context.pages) > before:',
        '            return context.pages[-1]',
        '        context.pages[0].wait_for_timeout(100)',
        '    raise AssertionError("no new tab opened")',
        '',
        '',
        `def test_${ctx.snakeName}(page: Page):`,
      ];
    },
    close: () => [],
    tryOpen: () => ['try:'],
    finallyOpen: () => ['finally:'],
    tryClose: () => [],
    goto: (u) => [`${pageVar(cur)}.goto(${val(u)})`],
    back: () => [`${pageVar(cur)}.go_back()`],
    forward: () => [`${pageVar(cur)}.go_forward()`],
    refresh: () => [`${pageVar(cur)}.reload()`],
    click: (el, o) => [`${L(el)}.click(${o.modifiers?.length ? `modifiers=[${o.modifiers.map(s).join(', ')}]` : ''})`],
    dblclick: (el) => [`${L(el)}.dblclick()`],
    rightClick: (el) => [`${L(el)}.click(button="right")`],
    hover: (el) => [`${L(el)}.hover()`],
    type: (el, v) => [`${L(el)}.fill(${val(v)})`],
    clear: (el) => [`${L(el)}.clear()`],
    press: (el, k) => [el ? `${L(el)}.press(${s(keyName(k))})` : `${pageVar(cur)}.keyboard.press(${s(keyName(k))})`],
    select: (el, values) => [`${L(el)}.select_option(${values.length === 1 ? val(values[0]) : `[${values.map(val).join(', ')}]`})`],
    setChecked: (el, c) => [`${L(el)}.${c ? 'check' : 'uncheck'}()`],
    upload: (el, files) => [`${L(el)}.set_input_files(${files.length === 1 ? s(files[0]) : `[${files.map(s).join(', ')}]`})`],
    scroll: (el, x, y) => [el ? `${L(el)}.evaluate("(e) => e.scrollTo(${int(x)}, ${int(y)})")` : `${pageVar(cur)}.evaluate("window.scrollTo(${int(x)}, ${int(y)})")`],
    dragTo: (el, to) => [`${L(el)}.drag_to(${L(to)})`],
    sleep: (ms) => [`${pageVar(cur)}.wait_for_timeout(${Math.max(0, int(ms))})  # prefer an assertion over a fixed wait`],
    waitLoad: () => [`${pageVar(cur)}.wait_for_load_state()`],
    waitUrl: (p) => [`${pageVar(cur)}.wait_for_url(re.compile(${s(p)}))`],
    waitVisible: (el, v) => [`${L(el)}.wait_for(state=${s(v ? 'visible' : 'hidden')})`],
    assert(a: Assertion, el, expected) {
      const e = a.regex ? `re.compile(${val(expected)})` : val(expected);
      const n = a.negate ? 'not_' : '';
      const P = `expect(${pageVar(cur)})`;
      const X = el ? `expect(${L(el)})` : '';
      switch (a.kind) {
        case 'url': return [`${P}.${n}to_have_url(${e})`];
        case 'title': return [`${P}.${n}to_have_title(${e})`];
        case 'visible': return [`${X}.${n}to_be_visible()`];
        case 'hidden': return [`${X}.${n}to_be_hidden()`];
        case 'enabled': return [`${X}.${n}to_be_enabled()`];
        case 'disabled': return [`${X}.${n}to_be_disabled()`];
        case 'checked': return [`${X}.${n}to_be_checked()`];
        case 'containsText': return [`${X}.${n}to_contain_text(${e})`];
        case 'hasText': return [`${X}.${n}to_have_text(${e})`];
        case 'value': return [`${X}.${n}to_have_value(${e})`];
        case 'attribute': return [`${X}.${n}to_have_attribute(${s(a.attribute ?? '')}, ${e})`];
        case 'count': return [`${X}.${n}to_have_count(${int(Number(a.expected))})`];
      }
      return [];
    },
    beforePopup: (alias) => [`before_${alias} = len(${pageVar(cur)}.context.pages)`],
    afterPopup: (alias) => { const line = `${pageVar(alias)} = new_page(${pageVar(cur)}.context, before_${alias})`; cur = alias; return [line]; },
    switchTab: (alias) => { cur = alias; return [`${pageVar(alias)}.bring_to_front()`]; },
    closeTab: (alias) => { cur = 'page'; return [`${pageVar(alias)}.close()`]; },
    dialog: (accept, text) => [`${pageVar(cur)}.once("dialog", lambda dialog: dialog.${accept ? `accept(${text !== undefined ? s(text) : ''})` : 'dismiss()'})`],
    screenshot: (file, el) => [`${el ? L(el) : pageVar(cur)}.screenshot(path=${s(file)})`],
  };
}

// ---------------------------------------------------------------- Java
export const playwrightJavaLang: Lang = {
  candidate(sel, root) {
    const o = sel.options ?? {};
    const opt = (cls: string, parts: string[]) => (parts.length ? `, new ${root}.${cls}()${parts.join('')}` : '');
    const ex = o.exact ? ['.setExact(true)'] : [];
    switch (sel.strategy) {
      case 'testid': return `.getByTestId(${s(sel.value)})`;
      case 'role': return `.getByRole(AriaRole.${ROLE_ENUM(sel.value)}${opt('GetByRoleOptions', [...(o.name !== undefined ? [`.setName(${s(o.name)})`] : []), ...ex])})`;
      case 'label': return `.getByLabel(${s(sel.value)}${opt('GetByLabelOptions', ex)})`;
      case 'placeholder': return `.getByPlaceholder(${s(sel.value)}${opt('GetByPlaceholderOptions', ex)})`;
      case 'alt': return `.getByAltText(${s(sel.value)}${opt('GetByAltTextOptions', ex)})`;
      case 'title': return `.getByTitle(${s(sel.value)}${opt('GetByTitleOptions', ex)})`;
      case 'text': return `.getByText(${s(sel.value)}${opt('GetByTextOptions', ex)})`;
      case 'xpath': return `.locator(${s('xpath=' + sel.value)})`;
      default: return `.locator(${s(sel.value)})`;
    }
  },
  filterHasText: (t) => `.filter(new Locator.FilterOptions().setHasText(${s(t)}))`,
  nth: (i) => `.nth(${i})`,
  contentFrame: '.contentFrame()',
};

export function playwrightJava(): Dialect {
  let cur = 'page';
  const L = (el: El) => locatorWith(playwrightJavaLang, pageVar(cur), el.target);
  const val = (parts: ValuePart[]) => parts.map((p) => ('lit' in p ? s(p.lit) : `env(${s(p.env)}, ${s(p.fallback ?? '')})`)).join(' + ') || '""';
  const P = () => pageVar(cur);
  return {
    recordedLocators: true,
    dialogBefore: true,
    indent: '    ',
    bodyDepth: 2,
    comment: (t) => (t ? `// ${oneLine(t)}` : ''),
    open(ctx: FileContext) {
      cur = 'page';
      return [
        `// ${oneLine(ctx.testName)}: exported by healwright for Playwright (Java + JUnit 5).`,
        '// Run: put this file in src/test/java and run "mvn test" (needs com.microsoft.playwright:playwright and junit-jupiter).',
        ...(ctx.secrets.length ? [`// Secrets are read from environment variables: ${oneLine(ctx.secrets.join(', '))}`] : []),
        ...(ctx.variables.length ? [`// Test data can be overridden with: ${ctx.variables.map((v) => v.env).join(', ')}`] : []),
        'import static com.microsoft.playwright.assertions.PlaywrightAssertions.assertThat;',
        '',
        'import com.microsoft.playwright.*;',
        'import com.microsoft.playwright.options.*;',
        'import java.nio.file.Paths;',
        'import java.util.regex.Pattern;',
        'import org.junit.jupiter.api.*;',
        '',
        `class ${ctx.className}Test {`,
        '    static Playwright playwright;',
        '    static Browser browser;',
        '    BrowserContext context;',
        '    Page page;',
        '',
        '    static String env(String name, String fallback) {',
        '        String v = System.getenv(name);',
        '        return v != null ? v : fallback;',
        '    }',
        '',
        '    @BeforeAll',
        '    static void launch() {',
        '        playwright = Playwright.create();',
        '        BrowserType.LaunchOptions options = new BrowserType.LaunchOptions().setHeadless(!"0".equals(System.getenv("HEADLESS")));',
        '        // CHROME_BIN: use an installed Chrome / Chromium instead of the one Playwright downloads.',
        '        if (System.getenv("CHROME_BIN") != null) options.setExecutablePath(Paths.get(System.getenv("CHROME_BIN")));',
        '        browser = playwright.chromium().launch(options);',
        '    }',
        '',
        '    @AfterAll',
        '    static void shutdown() {',
        '        playwright.close();',
        '    }',
        '',
        '    @BeforeEach',
        '    void openPage() {',
        '        context = browser.newContext();',
        '        page = context.newPage();',
        '    }',
        '',
        '    @AfterEach',
        '    void closeContext() {',
        '        context.close();',
        '    }',
        '',
        '    /** The tab a step opened (waits for it). */',
        '    Page newPage(int before) {',
        '        for (int i = 0; i < 100 && context.pages().size() <= before; i++) page.waitForTimeout(100);',
        '        if (context.pages().size() <= before) throw new AssertionError("no new tab opened");',
        '        return context.pages().get(context.pages().size() - 1);',
        '    }',
        '',
        '    @Test',
        `    @DisplayName(${s(ctx.testName)})`,
        '    void run() {',
      ];
    },
    close: () => ['    }', '}'],
    tryOpen: () => ['try {'],
    finallyOpen: () => ['} finally {'],
    tryClose: () => ['}'],
    goto: (u) => [`${P()}.navigate(${val(u)});`],
    back: () => [`${P()}.goBack();`],
    forward: () => [`${P()}.goForward();`],
    refresh: () => [`${P()}.reload();`],
    click: (el, o) => [`${L(el)}.click(${o.modifiers?.length ? `new Locator.ClickOptions().setModifiers(java.util.Arrays.asList(${o.modifiers.map((m) => `KeyboardModifier.${m.toUpperCase()}`).join(', ')}))` : ''});`],
    dblclick: (el) => [`${L(el)}.dblclick();`],
    rightClick: (el) => [`${L(el)}.click(new Locator.ClickOptions().setButton(MouseButton.RIGHT));`],
    hover: (el) => [`${L(el)}.hover();`],
    type: (el, v) => [`${L(el)}.fill(${val(v)});`],
    clear: (el) => [`${L(el)}.clear();`],
    press: (el, k) => [el ? `${L(el)}.press(${s(keyName(k))});` : `${P()}.keyboard().press(${s(keyName(k))});`],
    select: (el, values) => [`${L(el)}.selectOption(${values.length === 1 ? val(values[0]) : `new String[] {${values.map(val).join(', ')}}`});`],
    setChecked: (el, c) => [`${L(el)}.${c ? 'check' : 'uncheck'}();`],
    upload: (el, files) => [`${L(el)}.setInputFiles(${files.length === 1 ? `Paths.get(${s(files[0])})` : `new java.nio.file.Path[] {${files.map((f) => `Paths.get(${s(f)})`).join(', ')}}`});`],
    scroll: (el, x, y) => [el ? `${L(el)}.evaluate("e => e.scrollTo(${int(x)}, ${int(y)})");` : `${P()}.evaluate("window.scrollTo(${int(x)}, ${int(y)})");`],
    dragTo: (el, to) => [`${L(el)}.dragTo(${L(to)});`],
    sleep: (ms) => [`${P()}.waitForTimeout(${Math.max(0, int(ms))}); // prefer an assertion over a fixed wait`],
    waitLoad: () => [`${P()}.waitForLoadState();`],
    waitUrl: (p) => [`${P()}.waitForURL(Pattern.compile(${s(p)}));`],
    waitVisible: (el, v) => [`${L(el)}.waitFor(new Locator.WaitForOptions().setState(WaitForSelectorState.${v ? 'VISIBLE' : 'HIDDEN'}));`],
    assert(a: Assertion, el, expected) {
      const e = a.regex ? `Pattern.compile(${val(expected)})` : val(expected);
      const n = a.negate ? '.not()' : '';
      const PA = `assertThat(${P()})${n}`;
      const X = el ? `assertThat(${L(el)})${n}` : '';
      switch (a.kind) {
        case 'url': return [`${PA}.hasURL(${e});`];
        case 'title': return [`${PA}.hasTitle(${e});`];
        case 'visible': return [`${X}.isVisible();`];
        case 'hidden': return [`${X}.isHidden();`];
        case 'enabled': return [`${X}.isEnabled();`];
        case 'disabled': return [`${X}.isDisabled();`];
        case 'checked': return [`${X}.isChecked();`];
        case 'containsText': return [`${X}.containsText(${e});`];
        case 'hasText': return [`${X}.hasText(${e});`];
        case 'value': return [`${X}.hasValue(${e});`];
        case 'attribute': return [`${X}.hasAttribute(${s(a.attribute ?? '')}, ${e});`];
        case 'count': return [`${X}.hasCount(${int(Number(a.expected))});`];
      }
      return [];
    },
    beforePopup: (alias) => [`int before_${alias} = context.pages().size();`],
    afterPopup: (alias) => { const line = `Page ${pageVar(alias)} = newPage(before_${alias});`; cur = alias; return [line]; },
    switchTab: (alias) => { cur = alias; return [`${pageVar(alias)}.bringToFront();`]; },
    closeTab: (alias) => { cur = 'page'; return [`${pageVar(alias)}.close();`]; },
    dialog: (accept, text) => [`${P()}.onceDialog(dialog -> dialog.${accept ? `accept(${text !== undefined ? s(text) : ''})` : 'dismiss()'});`],
    screenshot: (file, el) => [el ? `${L(el)}.screenshot(new Locator.ScreenshotOptions().setPath(Paths.get(${s(file)})));` : `${P()}.screenshot(new Page.ScreenshotOptions().setPath(Paths.get(${s(file)})));`],
  };
}

// ---------------------------------------------------------------- C#
const cs: Lang = {
  candidate(sel) {
    const o = sel.options ?? {};
    const opt = (parts: string[]) => (parts.length ? `, new() { ${parts.join(', ')} }` : '');
    const ex = o.exact ? ['Exact = true'] : [];
    switch (sel.strategy) {
      case 'testid': return `.GetByTestId(${s(sel.value)})`;
      case 'role': return `.GetByRole(AriaRole.${ROLE_ENUM_CS(sel.value)}${opt([...(o.name !== undefined ? [`Name = ${s(o.name)}`] : []), ...ex])})`;
      case 'label': return `.GetByLabel(${s(sel.value)}${opt(ex)})`;
      case 'placeholder': return `.GetByPlaceholder(${s(sel.value)}${opt(ex)})`;
      case 'alt': return `.GetByAltText(${s(sel.value)}${opt(ex)})`;
      case 'title': return `.GetByTitle(${s(sel.value)}${opt(ex)})`;
      case 'text': return `.GetByText(${s(sel.value)}${opt(ex)})`;
      case 'xpath': return `.Locator(${s('xpath=' + sel.value)})`;
      default: return `.Locator(${s(sel.value)})`;
    }
  },
  filterHasText: (t) => `.Filter(new() { HasText = ${s(t)} })`,
  nth: (i) => `.Nth(${i})`,
  contentFrame: '.ContentFrame',
};

export function playwrightCsharp(): Dialect {
  let cur = 'page';
  const P = () => (pageVar(cur) === 'page' ? 'Page' : pageVar(cur));
  const L = (el: El) => locatorWith(cs, P(), el.target);
  const val = (parts: ValuePart[]) => parts.map((p) => ('lit' in p ? s(p.lit) : `Env(${s(p.env)}, ${s(p.fallback ?? '')})`)).join(' + ') || '""';
  let dialogs = 0;
  return {
    recordedLocators: true,
    dialogBefore: true,
    indent: '    ',
    bodyDepth: 2,
    comment: (t) => (t ? `// ${oneLine(t)}` : ''),
    open(ctx: FileContext) {
      cur = 'page';
      return [
        `// ${oneLine(ctx.testName)}: exported by healwright for Playwright (C# + NUnit).`,
        '// Run: dotnet add package Microsoft.Playwright.NUnit, build, run "pwsh bin/Debug/net8.0/playwright.ps1 install chromium", then "dotnet test".',
        ...(ctx.secrets.length ? [`// Secrets are read from environment variables: ${oneLine(ctx.secrets.join(', '))}`] : []),
        ...(ctx.variables.length ? [`// Test data can be overridden with: ${ctx.variables.map((v) => v.env).join(', ')}`] : []),
        'using System;',
        'using System.Text.RegularExpressions;',
        'using System.Threading.Tasks;',
        'using Microsoft.Playwright;',
        'using Microsoft.Playwright.NUnit;',
        'using NUnit.Framework;',
        '',
        'namespace Healwright.Exported;',
        '',
        '[Parallelizable(ParallelScope.Self)]',
        '[TestFixture]',
        `public class ${ctx.className}Test : PageTest`,
        '{',
        '    static string Env(string name, string fallback) => Environment.GetEnvironmentVariable(name) ?? fallback;',
        '',
        '    /// <summary>The tab a step opened (waits for it).</summary>',
        '    async Task<IPage> NewPage(int before)',
        '    {',
        '        for (var i = 0; i < 100 && Context.Pages.Count <= before; i++) await Page.WaitForTimeoutAsync(100);',
        '        if (Context.Pages.Count <= before) throw new AssertionException("no new tab opened");',
        '        return Context.Pages[Context.Pages.Count - 1];',
        '    }',
        '',
        `    [Test(Description = ${s(ctx.testName)})]`,
        '    public async Task Run()',
        '    {',
      ];
    },
    close: () => ['    }', '}'],
    tryOpen: () => ['try', '{'],
    finallyOpen: () => ['}', 'finally', '{'],
    tryClose: () => ['}'],
    goto: (u) => [`await ${P()}.GotoAsync(${val(u)});`],
    back: () => [`await ${P()}.GoBackAsync();`],
    forward: () => [`await ${P()}.GoForwardAsync();`],
    refresh: () => [`await ${P()}.ReloadAsync();`],
    click: (el, o) => [`await ${L(el)}.ClickAsync(${o.modifiers?.length ? `new() { Modifiers = new[] { ${o.modifiers.map((m) => `KeyboardModifier.${m}`).join(', ')} } }` : ''});`],
    dblclick: (el) => [`await ${L(el)}.DblClickAsync();`],
    rightClick: (el) => [`await ${L(el)}.ClickAsync(new() { Button = MouseButton.Right });`],
    hover: (el) => [`await ${L(el)}.HoverAsync();`],
    type: (el, v) => [`await ${L(el)}.FillAsync(${val(v)});`],
    clear: (el) => [`await ${L(el)}.ClearAsync();`],
    press: (el, k) => [el ? `await ${L(el)}.PressAsync(${s(keyName(k))});` : `await ${P()}.Keyboard.PressAsync(${s(keyName(k))});`],
    select: (el, values) => [`await ${L(el)}.SelectOptionAsync(${values.length === 1 ? val(values[0]) : `new[] { ${values.map(val).join(', ')} }`});`],
    setChecked: (el, c) => [`await ${L(el)}.${c ? 'CheckAsync' : 'UncheckAsync'}();`],
    upload: (el, files) => [`await ${L(el)}.SetInputFilesAsync(${files.length === 1 ? s(files[0]) : `new[] { ${files.map(s).join(', ')} }`});`],
    scroll: (el, x, y) => [el ? `await ${L(el)}.EvaluateAsync("e => e.scrollTo(${int(x)}, ${int(y)})");` : `await ${P()}.EvaluateAsync("window.scrollTo(${int(x)}, ${int(y)})");`],
    dragTo: (el, to) => [`await ${L(el)}.DragToAsync(${L(to)});`],
    sleep: (ms) => [`await ${P()}.WaitForTimeoutAsync(${Math.max(0, int(ms))}); // prefer an assertion over a fixed wait`],
    waitLoad: () => [`await ${P()}.WaitForLoadStateAsync();`],
    waitUrl: (p) => [`await ${P()}.WaitForURLAsync(new Regex(${s(p)}));`],
    waitVisible: (el, v) => [`await ${L(el)}.WaitForAsync(new() { State = WaitForSelectorState.${v ? 'Visible' : 'Hidden'} });`],
    assert(a: Assertion, el, expected) {
      const e = a.regex ? `new Regex(${val(expected)})` : val(expected);
      const n = a.negate ? '.Not' : '';
      const PA = `await Expect(${P()})${n}`;
      const X = el ? `await Expect(${L(el)})${n}` : '';
      switch (a.kind) {
        case 'url': return [`${PA}.ToHaveURLAsync(${e});`];
        case 'title': return [`${PA}.ToHaveTitleAsync(${e});`];
        case 'visible': return [`${X}.ToBeVisibleAsync();`];
        case 'hidden': return [`${X}.ToBeHiddenAsync();`];
        case 'enabled': return [`${X}.ToBeEnabledAsync();`];
        case 'disabled': return [`${X}.ToBeDisabledAsync();`];
        case 'checked': return [`${X}.ToBeCheckedAsync();`];
        case 'containsText': return [`${X}.ToContainTextAsync(${e});`];
        case 'hasText': return [`${X}.ToHaveTextAsync(${e});`];
        case 'value': return [`${X}.ToHaveValueAsync(${e});`];
        case 'attribute': return [`${X}.ToHaveAttributeAsync(${s(a.attribute ?? '')}, ${e});`];
        case 'count': return [`${X}.ToHaveCountAsync(${int(Number(a.expected))});`];
      }
      return [];
    },
    beforePopup: (alias) => [`var before_${alias} = Context.Pages.Count;`],
    afterPopup: (alias) => { const line = `var ${pageVar(alias)} = await NewPage(before_${alias});`; cur = alias; return [line]; },
    switchTab: (alias) => { cur = alias; return [`await ${P()}.BringToFrontAsync();`]; },
    closeTab: (alias) => { const p = pageVar(alias) === 'page' ? 'Page' : pageVar(alias); cur = 'page'; return [`await ${p}.CloseAsync();`]; },
    dialog: (accept, text) => {
      const h = `onDialog${++dialogs}`;
      return [
        `EventHandler<IDialog>? ${h} = null;`,
        `${h} = async (_, dialog) => { ${P()}.Dialog -= ${h}; await dialog.${accept ? `AcceptAsync(${text !== undefined ? s(text) : ''})` : 'DismissAsync()'}; };`,
        `${P()}.Dialog += ${h};`,
      ];
    },
    screenshot: (file, el) => [`await ${el ? L(el) : P()}.ScreenshotAsync(new() { Path = ${s(file)} });`],
  };
}
