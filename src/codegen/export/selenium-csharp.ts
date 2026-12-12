import type { Assertion } from '../../model/actions.js';
import type { WdLocator } from '../webdriver-locators.js';
import { oneLine, type Dialect, type El, type FileContext, type KeySpec, type ValuePart } from './common.js';
import { seleniumCsKey } from './keys.js';

/** Selenium 4 + NUnit (.NET 6+). */
const s = (v: string) => JSON.stringify(String(v ?? '')).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const by = (l: WdLocator) => `${l.using === 'xpath' ? 'By.XPath' : 'By.CssSelector'}(${s(l.value)})`;
const locArgs = (l: WdLocator) => `${by(l)}${l.index ? `, ${l.index}` : ''}`;
const val = (parts: ValuePart[]) => parts.map((p) => ('lit' in p ? s(p.lit) : `Env(${s(p.env)}, ${s(p.fallback ?? '')})`)).join(' + ') || '""';
const key = (k: KeySpec) => (seleniumCsKey(k.key) ? `Keys.${seleniumCsKey(k.key)}` : s(k.key));
const mod = (m: string) => `Keys.${seleniumCsKey(m)}`;
const find = (el: El) => `Find(${locArgs(el.loc)})`;
const inFrames = (el: El | undefined, lines: string[]) => {
  if (!el?.frames.length) return lines;
  return [...el.frames.map((f) => `driver.SwitchTo().Frame(Find(${locArgs(f)}));`), ...lines, 'driver.SwitchTo().DefaultContent();'];
};
const js = '((IJavaScriptExecutor)driver)';
const int = (n: number) => Math.trunc(n) || 0;

export const seleniumCsharp: Dialect = {
  indent: '    ',
  bodyDepth: 3,
  comment: (t) => (t ? `// ${oneLine(t)}` : ''),
  open(ctx: FileContext) {
    return [
      `// ${oneLine(ctx.testName)}: exported by healwright for Selenium (C# + NUnit).`,
      '// Run: dotnet add package Selenium.WebDriver Selenium.Support NUnit NUnit3TestAdapter Microsoft.NET.Test.Sdk, then "dotnet test".',
      '// Grid: SELENIUM_REMOTE_URL=http://<healwright>/wd/hub runs it on a remote grid instead of a local Chrome.',
      ...(ctx.secrets.length ? [`// Secrets are read from environment variables: ${oneLine(ctx.secrets.join(', '))}`] : []),
      ...(ctx.variables.length ? [`// Test data can be overridden with: ${ctx.variables.map((v) => v.env).join(', ')}`] : []),
      'using System;',
      'using System.Collections.Generic;',
      'using System.Globalization;',
      'using System.IO;',
      'using System.Linq;',
      'using System.Text.RegularExpressions;',
      'using System.Threading;',
      'using NUnit.Framework;',
      'using OpenQA.Selenium;',
      'using OpenQA.Selenium.Chrome;',
      'using OpenQA.Selenium.Interactions;',
      'using OpenQA.Selenium.Remote;',
      'using OpenQA.Selenium.Support.UI;',
      '',
      'namespace Healwright.Exported',
      '{',
      '    [TestFixture]',
      `    public class ${ctx.className}Test`,
      '    {',
      '        static readonly TimeSpan Timeout = TimeSpan.FromSeconds(double.Parse(Env("HEALWRIGHT_TIMEOUT", "10"), CultureInfo.InvariantCulture));',
      '        IWebDriver driver = null!;',
      '        readonly Dictionary<string, string> tabs = new();',
      '',
      '        static string Env(string name, string fallback) => Environment.GetEnvironmentVariable(name) ?? fallback;',
      '',
      '        [SetUp]',
      '        public void Start()',
      '        {',
      '            var options = new ChromeOptions();',
      '            if (Env("HEADLESS", "1") != "0") options.AddArgument("--headless=new");',
      '            foreach (var arg in Env("CHROME_ARGS", "").Split(\' \', StringSplitOptions.RemoveEmptyEntries)) options.AddArgument(arg);',
      '            var bin = Environment.GetEnvironmentVariable("CHROME_BIN");',
      '            if (bin != null) options.BinaryLocation = bin;',
      '            var remote = Environment.GetEnvironmentVariable("SELENIUM_REMOTE_URL");',
      '            driver = remote != null ? new RemoteWebDriver(new Uri(remote), options) : new ChromeDriver(options);',
      '            tabs["page"] = driver.CurrentWindowHandle;',
      '        }',
      '',
      '        [TearDown]',
      '        public void Stop()',
      '        {',
      '            driver?.Quit();',
      '            driver?.Dispose();',
      '        }',
      '',
      '        /// <summary>Waits for the element (like an auto-waiting framework would), then returns it.</summary>',
      '        IWebElement Find(By by, int index = 0)',
      '        {',
      '            var wait = new WebDriverWait(driver, Timeout) { Message = "element not found: " + by };',
      '            return wait.Until(d => { var els = d.FindElements(by); return els.Count > index ? els[index] : null; })!;',
      '        }',
      '',
      '        IWebElement Element(By by, int index = 0)',
      '        {',
      '            var els = driver.FindElements(by);',
      '            if (els.Count <= index) throw new NoSuchElementException("not found: " + by);',
      '            return els[index];',
      '        }',
      '',
      '        bool IsVisible(By by, int index = 0)',
      '        {',
      '            var els = driver.FindElements(by);',
      '            return els.Count > index && els[index].Displayed;',
      '        }',
      '',
      '        static string Norm(string? s) => Regex.Replace(s ?? "", @"\\s+", " ").Trim();',
      '',
      '        /// <summary>Retries a check until it passes or the timeout ends (a retrying assertion).</summary>',
      '        static void Eventually(Func<bool> check, string message)',
      '        {',
      '            var end = DateTime.UtcNow + Timeout;',
      '            while (true)',
      '            {',
      '                try { if (check()) return; } catch (WebDriverException) { } catch (InvalidOperationException) { }',
      '                if (DateTime.UtcNow > end) throw new AssertionException(message);',
      '                Thread.Sleep(100);',
      '            }',
      '        }',
      '',
      '        static void Fill(IWebElement el, string value)',
      '        {',
      '            el.Clear();',
      '            el.SendKeys(value);',
      '        }',
      '',
      '        static void SelectOption(IWebElement el, string value)',
      '        {',
      '            var s = new SelectElement(el);',
      '            try { s.SelectByValue(value); } catch (NoSuchElementException) { s.SelectByText(value); }',
      '        }',
      '',
      '        static void SetChecked(IWebElement el, bool isChecked)',
      '        {',
      '            if (el.Selected != isChecked) el.Click();',
      '        }',
      '',
      '        string NewTab(ICollection<string> before)',
      '        {',
      '            new WebDriverWait(driver, Timeout) { Message = "no new tab opened" }.Until(d => d.WindowHandles.Count > before.Count);',
      '            var handle = driver.WindowHandles.First(h => !before.Contains(h));',
      '            driver.SwitchTo().Window(handle);',
      '            return handle;',
      '        }',
      '',
      `        [Test(Description = ${s(ctx.testName)})]`,
      '        public void Run()',
      '        {',
    ];
  },
  close: () => ['        }', '    }', '}'],
  tryOpen: () => ['try', '{'],
  finallyOpen: () => ['}', 'finally', '{'],
  tryClose: () => ['}'],
  goto: (u) => [`driver.Navigate().GoToUrl(${val(u)});`],
  back: () => ['driver.Navigate().Back();'],
  forward: () => ['driver.Navigate().Forward();'],
  refresh: () => ['driver.Navigate().Refresh();'],
  click: (el, o) => inFrames(el, o.modifiers?.length
    ? [`new Actions(driver)${o.modifiers.map((m) => `.KeyDown(${mod(m)})`).join('')}.Click(${find(el)})${o.modifiers.map((m) => `.KeyUp(${mod(m)})`).join('')}.Perform();`]
    : [`${find(el)}.Click();`]),
  dblclick: (el) => inFrames(el, [`new Actions(driver).DoubleClick(${find(el)}).Perform();`]),
  rightClick: (el) => inFrames(el, [`new Actions(driver).ContextClick(${find(el)}).Perform();`]),
  hover: (el) => inFrames(el, [`new Actions(driver).MoveToElement(${find(el)}).Perform();`]),
  type: (el, v) => inFrames(el, [`Fill(${find(el)}, ${val(v)});`]),
  clear: (el) => inFrames(el, [`${find(el)}.Clear();`]),
  press(el, k) {
    if (el) return inFrames(el, [`${find(el)}.SendKeys(${[...k.modifiers.map(mod), key(k)].join(' + ')});`]);
    return [`new Actions(driver)${k.modifiers.map((m) => `.KeyDown(${mod(m)})`).join('')}.SendKeys(${key(k)})${k.modifiers.map((m) => `.KeyUp(${mod(m)})`).join('')}.Perform();`];
  },
  select: (el, values) => inFrames(el, values.map((v) => `SelectOption(${find(el)}, ${val(v)});`)),
  setChecked: (el, c) => inFrames(el, [`SetChecked(${find(el)}, ${c});`]),
  upload: (el, files) => inFrames(el, [`${find(el)}.SendKeys(${files.map((f) => `Path.GetFullPath(${s(f)})`).join(' + "\\n" + ')}); // files next to the project`]),
  scroll: (el, x, y) => (el
    ? inFrames(el, [`${js}.ExecuteScript("arguments[0].scrollTo(arguments[1], arguments[2])", ${find(el)}, ${int(x)}, ${int(y)});`])
    : [`${js}.ExecuteScript("window.scrollTo(arguments[0], arguments[1])", ${int(x)}, ${int(y)});`]),
  dragTo: (el, to) => inFrames(el, [`new Actions(driver).DragAndDrop(${find(el)}, ${find(to)}).Perform();`]),
  sleep: (ms) => [`Thread.Sleep(${Math.max(0, int(ms))}); // prefer a check over a fixed wait`],
  waitLoad: () => [`new WebDriverWait(driver, Timeout).Until(d => "complete".Equals(((IJavaScriptExecutor)d).ExecuteScript("return document.readyState")));`],
  waitUrl: (p) => [`new WebDriverWait(driver, Timeout).Until(d => Regex.IsMatch(d.Url, ${s(p)}));`],
  waitVisible: (el, v) => inFrames(el, [`Eventually(() => ${v ? '' : '!'}IsVisible(${locArgs(el.loc)}), ${s(`${el.loc.value} to be ${v ? 'visible' : 'hidden'}`)});`]),
  assert(a: Assertion, el, expected) {
    const e = val(expected);
    const L = el ? locArgs(el.loc) : '';
    const elx = `Element(${L})`;
    const rx = (subject: string) => `Regex.IsMatch(${subject} ?? "", ${e})`;
    let cond: string;
    switch (a.kind) {
      case 'url': cond = a.regex ? rx('driver.Url') : `driver.Url == ${e}`; break;
      case 'title': cond = a.regex ? rx('driver.Title') : `driver.Title == ${e}`; break;
      case 'visible': cond = `IsVisible(${L})`; break;
      case 'hidden': cond = `!IsVisible(${L})`; break;
      case 'enabled': cond = `${elx}.Enabled`; break;
      case 'disabled': cond = `!${elx}.Enabled`; break;
      case 'checked': cond = `${elx}.Selected`; break;
      case 'containsText': cond = a.regex ? rx(`${elx}.Text`) : `Norm(${elx}.Text).Contains(${e})`; break;
      case 'hasText': cond = a.regex ? rx(`${elx}.Text`) : `Norm(${elx}.Text) == Norm(${e})`; break;
      case 'value': cond = a.regex ? rx(`${elx}.GetDomProperty("value")`) : `${elx}.GetDomProperty("value") == ${e}`; break;
      case 'attribute': cond = a.regex ? rx(`${elx}.GetDomAttribute(${s(a.attribute ?? '')})`) : `${elx}.GetDomAttribute(${s(a.attribute ?? '')}) == ${e}`; break;
      case 'count': cond = `driver.FindElements(${by(el!.loc)}).Count == ${int(Number(a.expected))}`; break;
    }
    const msg = s(`expected ${a.negate ? 'not ' : ''}${a.kind}${a.expected !== undefined ? ` ${a.expected}` : ''}${el ? ` on ${el.loc.value}` : ''}`);
    return inFrames(el, [`Eventually(() => ${a.negate ? `!(${cond})` : cond}, ${msg});`]);
  },
  beforePopup: (alias) => [`var before_${alias} = driver.WindowHandles.ToList();`],
  afterPopup: (alias) => [`tabs[${s(alias)}] = NewTab(before_${alias});`],
  switchTab: (alias) => [`driver.SwitchTo().Window(tabs[${s(alias)}]);`],
  closeTab: (alias) => [`driver.SwitchTo().Window(tabs[${s(alias)}]);`, 'driver.Close();', 'driver.SwitchTo().Window(tabs["page"]);'],
  dialog: (accept, text) => [
    '{',
    '    var alert = new WebDriverWait(driver, Timeout).Until(d => { try { return d.SwitchTo().Alert(); } catch (NoAlertPresentException) { return null; } })!;',
    ...(accept && text !== undefined ? [`    alert.SendKeys(${s(text)});`] : []),
    accept ? '    alert.Accept();' : '    alert.Dismiss();',
    '}',
  ],
  screenshot: (file, el) => (el
    ? inFrames(el, [`((ITakesScreenshot)${find(el)}).GetScreenshot().SaveAsFile(${s(file)});`])
    : [`((ITakesScreenshot)driver).GetScreenshot().SaveAsFile(${s(file)});`]),
};
