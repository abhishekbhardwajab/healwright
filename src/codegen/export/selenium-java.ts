import type { Assertion } from '../../model/actions.js';
import type { WdLocator } from '../webdriver-locators.js';
import { oneLine, type Dialect, type El, type FileContext, type KeySpec, type ValuePart } from './common.js';
import { seleniumKey } from './keys.js';

/** Selenium 4 + JUnit 5 (Java 11+). */
const s = (v: string) => JSON.stringify(String(v ?? '')).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const by = (l: WdLocator) => `${l.using === 'xpath' ? 'By.xpath' : 'By.cssSelector'}(${s(l.value)})`;
const locArgs = (l: WdLocator) => `${by(l)}, ${l.index ?? 0}`;
const val = (parts: ValuePart[]) => parts.map((p) => ('lit' in p ? s(p.lit) : `env(${s(p.env)}, ${s(p.fallback ?? '')})`)).join(' + ') || '""';
const key = (k: KeySpec) => (seleniumKey(k.key) ? `Keys.${seleniumKey(k.key)}` : s(k.key));
const mod = (m: string) => `Keys.${seleniumKey(m)}`;
const find = (el: El) => `find(${locArgs(el.loc)})`;
const inFrames = (el: El | undefined, lines: string[]) => {
  if (!el?.frames.length) return lines;
  return [...el.frames.map((f) => `driver.switchTo().frame(find(${locArgs(f)}));`), ...lines, 'driver.switchTo().defaultContent();'];
};
const js = '((JavascriptExecutor) driver)';
const int = (n: number) => Math.trunc(n) || 0;

export const seleniumJava: Dialect = {
  indent: '    ',
  bodyDepth: 2,
  comment: (t) => (t ? `// ${oneLine(t)}` : ''),
  open(ctx: FileContext) {
    const cls = `${ctx.className}Test`;
    return [
      `// ${oneLine(ctx.testName)}: exported by healwright for Selenium (Java + JUnit 5).`,
      `// Run: put this file in src/test/java and run "mvn test" (needs selenium-java and junit-jupiter).`,
      '// Grid: SELENIUM_REMOTE_URL=http://<healwright>/wd/hub runs it on a remote grid instead of a local Chrome.',
      ...(ctx.secrets.length ? [`// Secrets are read from environment variables: ${oneLine(ctx.secrets.join(', '))}`] : []),
      ...(ctx.variables.length ? [`// Test data can be overridden with: ${ctx.variables.map((v) => v.env).join(', ')}`] : []),
      'import java.net.URL;',
      'import java.nio.file.Files;',
      'import java.nio.file.Paths;',
      'import java.time.Duration;',
      'import java.util.HashMap;',
      'import java.util.HashSet;',
      'import java.util.List;',
      'import java.util.Map;',
      'import java.util.Set;',
      'import java.util.function.BooleanSupplier;',
      'import java.util.regex.Pattern;',
      'import org.junit.jupiter.api.AfterEach;',
      'import org.junit.jupiter.api.BeforeEach;',
      'import org.junit.jupiter.api.DisplayName;',
      'import org.junit.jupiter.api.Test;',
      'import org.openqa.selenium.*;',
      'import org.openqa.selenium.chrome.ChromeDriver;',
      'import org.openqa.selenium.chrome.ChromeOptions;',
      'import org.openqa.selenium.interactions.Actions;',
      'import org.openqa.selenium.remote.RemoteWebDriver;',
      'import org.openqa.selenium.support.ui.ExpectedConditions;',
      'import org.openqa.selenium.support.ui.Select;',
      'import org.openqa.selenium.support.ui.WebDriverWait;',
      '',
      `class ${cls} {`,
      '    static final Duration TIMEOUT = Duration.ofMillis((long) (Double.parseDouble(env("HEALWRIGHT_TIMEOUT", "10")) * 1000));',
      '    WebDriver driver;',
      '    final Map<String, String> tabs = new HashMap<>();',
      '',
      '    static String env(String name, String fallback) {',
      '        String v = System.getenv(name);',
      '        return v != null ? v : fallback;',
      '    }',
      '',
      '    @BeforeEach',
      '    void start() throws Exception {',
      '        ChromeOptions options = new ChromeOptions();',
      '        if (!"0".equals(env("HEADLESS", "1"))) options.addArguments("--headless=new");',
      '        for (String arg : env("CHROME_ARGS", "").split("\\\\s+")) if (!arg.isEmpty()) options.addArguments(arg);',
      '        if (System.getenv("CHROME_BIN") != null) options.setBinary(System.getenv("CHROME_BIN"));',
      '        String remote = System.getenv("SELENIUM_REMOTE_URL");',
      '        driver = remote != null ? new RemoteWebDriver(new URL(remote), options) : new ChromeDriver(options);',
      '        tabs.put("page", driver.getWindowHandle());',
      '    }',
      '',
      '    @AfterEach',
      '    void stop() {',
      '        if (driver != null) driver.quit();',
      '    }',
      '',
      '    /** Waits for the element (like an auto-waiting framework would), then returns it. */',
      '    WebElement find(By by, int index) {',
      '        return new WebDriverWait(driver, TIMEOUT).withMessage("element not found: " + by).until(d -> {',
      '            List<WebElement> els = d.findElements(by);',
      '            return els.size() > index ? els.get(index) : null;',
      '        });',
      '    }',
      '',
      '    WebElement element(By by, int index) {',
      '        List<WebElement> els = driver.findElements(by);',
      '        if (els.size() <= index) throw new NoSuchElementException("not found: " + by);',
      '        return els.get(index);',
      '    }',
      '',
      '    boolean isVisible(By by, int index) {',
      '        List<WebElement> els = driver.findElements(by);',
      '        return els.size() > index && els.get(index).isDisplayed();',
      '    }',
      '',
      '    static String norm(String s) {',
      '        return s == null ? "" : s.trim().replaceAll("\\\\s+", " ");',
      '    }',
      '',
      '    static boolean matches(String pattern, String s) {',
      '        return s != null && Pattern.compile(pattern).matcher(s).find();',
      '    }',
      '',
      '    /** Retries a check until it passes or the timeout ends (a retrying assertion). */',
      '    void eventually(BooleanSupplier check, String message) throws InterruptedException {',
      '        long end = System.currentTimeMillis() + TIMEOUT.toMillis();',
      '        while (true) {',
      '            try {',
      '                if (check.getAsBoolean()) return;',
      '            } catch (RuntimeException ignored) {',
      '                // not there yet',
      '            }',
      '            if (System.currentTimeMillis() > end) throw new AssertionError(message);',
      '            Thread.sleep(100);',
      '        }',
      '    }',
      '',
      '    static void fill(WebElement el, String value) {',
      '        el.clear();',
      '        el.sendKeys(value);',
      '    }',
      '',
      '    static void selectOption(WebElement el, String value) {',
      '        Select s = new Select(el);',
      '        try {',
      '            s.selectByValue(value);',
      '        } catch (NoSuchElementException e) {',
      '            s.selectByVisibleText(value);',
      '        }',
      '    }',
      '',
      '    static void setChecked(WebElement el, boolean checked) {',
      '        if (el.isSelected() != checked) el.click();',
      '    }',
      '',
      '    String newTab(Set<String> before) {',
      '        new WebDriverWait(driver, TIMEOUT).withMessage("no new tab opened").until(d -> d.getWindowHandles().size() > before.size());',
      '        Set<String> now = new HashSet<>(driver.getWindowHandles());',
      '        now.removeAll(before);',
      '        String handle = now.iterator().next();',
      '        driver.switchTo().window(handle);',
      '        return handle;',
      '    }',
      '',
      '    @Test',
      `    @DisplayName(${s(ctx.testName)})`,
      '    void run() throws Exception {',
    ];
  },
  close: () => ['    }', '}'],
  tryOpen: () => ['try {'],
  finallyOpen: () => ['} finally {'],
  tryClose: () => ['}'],
  goto: (u) => [`driver.get(${val(u)});`],
  back: () => ['driver.navigate().back();'],
  forward: () => ['driver.navigate().forward();'],
  refresh: () => ['driver.navigate().refresh();'],
  click: (el, o) => inFrames(el, o.modifiers?.length
    ? [`new Actions(driver)${o.modifiers.map((m) => `.keyDown(${mod(m)})`).join('')}.click(${find(el)})${o.modifiers.map((m) => `.keyUp(${mod(m)})`).join('')}.perform();`]
    : [`${find(el)}.click();`]),
  dblclick: (el) => inFrames(el, [`new Actions(driver).doubleClick(${find(el)}).perform();`]),
  rightClick: (el) => inFrames(el, [`new Actions(driver).contextClick(${find(el)}).perform();`]),
  hover: (el) => inFrames(el, [`new Actions(driver).moveToElement(${find(el)}).perform();`]),
  type: (el, v) => inFrames(el, [`fill(${find(el)}, ${val(v)});`]),
  clear: (el) => inFrames(el, [`${find(el)}.clear();`]),
  press(el, k) {
    if (el) return inFrames(el, [`${find(el)}.sendKeys(${k.modifiers.length ? `Keys.chord(${[...k.modifiers.map(mod), key(k)].join(', ')})` : key(k)});`]);
    return [`new Actions(driver)${k.modifiers.map((m) => `.keyDown(${mod(m)})`).join('')}.sendKeys(${key(k)})${k.modifiers.map((m) => `.keyUp(${mod(m)})`).join('')}.perform();`];
  },
  select: (el, values) => inFrames(el, values.map((v) => `selectOption(${find(el)}, ${val(v)});`)),
  setChecked: (el, c) => inFrames(el, [`setChecked(${find(el)}, ${c});`]),
  upload: (el, files) => inFrames(el, [`${find(el)}.sendKeys(${files.map((f) => `Paths.get(${s(f)}).toAbsolutePath().toString()`).join(' + "\\n" + ')}); // files next to the project`]),
  scroll: (el, x, y) => (el
    ? inFrames(el, [`${js}.executeScript("arguments[0].scrollTo(arguments[1], arguments[2])", ${find(el)}, ${int(x)}, ${int(y)});`])
    : [`${js}.executeScript("window.scrollTo(arguments[0], arguments[1])", ${int(x)}, ${int(y)});`]),
  dragTo: (el, to) => inFrames(el, [`new Actions(driver).dragAndDrop(${find(el)}, ${find(to)}).perform();`]),
  sleep: (ms) => [`Thread.sleep(${Math.max(0, int(ms))}); // prefer a check over a fixed wait`],
  waitLoad: () => [`new WebDriverWait(driver, TIMEOUT).until(d -> "complete".equals(((JavascriptExecutor) d).executeScript("return document.readyState")));`],
  waitUrl: (p) => [`new WebDriverWait(driver, TIMEOUT).until(d -> matches(${s(p)}, d.getCurrentUrl()));`],
  waitVisible: (el, v) => inFrames(el, [`eventually(() -> ${v ? '' : '!'}isVisible(${locArgs(el.loc)}), ${s(`${el.loc.value} to be ${v ? 'visible' : 'hidden'}`)});`]),
  assert(a: Assertion, el, expected) {
    const e = val(expected);
    const L = el ? locArgs(el.loc) : '';
    const elx = `element(${L})`;
    let cond: string;
    switch (a.kind) {
      case 'url': cond = a.regex ? `matches(${e}, driver.getCurrentUrl())` : `${e}.equals(driver.getCurrentUrl())`; break;
      case 'title': cond = a.regex ? `matches(${e}, driver.getTitle())` : `${e}.equals(driver.getTitle())`; break;
      case 'visible': cond = `isVisible(${L})`; break;
      case 'hidden': cond = `!isVisible(${L})`; break;
      case 'enabled': cond = `${elx}.isEnabled()`; break;
      case 'disabled': cond = `!${elx}.isEnabled()`; break;
      case 'checked': cond = `${elx}.isSelected()`; break;
      case 'containsText': cond = a.regex ? `matches(${e}, ${elx}.getText())` : `norm(${elx}.getText()).contains(${e})`; break;
      case 'hasText': cond = a.regex ? `matches(${e}, ${elx}.getText())` : `norm(${elx}.getText()).equals(norm(${e}))`; break;
      case 'value': cond = a.regex ? `matches(${e}, ${elx}.getDomProperty("value"))` : `${e}.equals(${elx}.getDomProperty("value"))`; break;
      case 'attribute': cond = a.regex ? `matches(${e}, ${elx}.getDomAttribute(${s(a.attribute ?? '')}))` : `${e}.equals(${elx}.getDomAttribute(${s(a.attribute ?? '')}))`; break;
      case 'count': cond = `driver.findElements(${by(el!.loc)}).size() == ${int(Number(a.expected))}`; break;
    }
    const msg = s(`expected ${a.negate ? 'not ' : ''}${a.kind}${a.expected !== undefined ? ` ${a.expected}` : ''}${el ? ` on ${el.loc.value}` : ''}`);
    return inFrames(el, [`eventually(() -> ${a.negate ? `!(${cond})` : cond}, ${msg});`]);
  },
  beforePopup: (alias) => [`Set<String> before_${alias} = new HashSet<>(driver.getWindowHandles());`],
  afterPopup: (alias) => [`tabs.put(${s(alias)}, newTab(before_${alias}));`],
  switchTab: (alias) => [`driver.switchTo().window(tabs.get(${s(alias)}));`],
  closeTab: (alias) => [`driver.switchTo().window(tabs.get(${s(alias)}));`, 'driver.close();', 'driver.switchTo().window(tabs.get("page"));'],
  dialog: (accept, text) => [
    '{',
    '    Alert alert = new WebDriverWait(driver, TIMEOUT).until(ExpectedConditions.alertIsPresent());',
    ...(accept && text !== undefined ? [`    alert.sendKeys(${s(text)});`] : []),
    accept ? '    alert.accept();' : '    alert.dismiss();',
    '}',
  ],
  screenshot: (file, el) => (el
    ? inFrames(el, [`Files.write(Paths.get(${s(file)}), ${find(el)}.getScreenshotAs(OutputType.BYTES));`])
    : [`Files.write(Paths.get(${s(file)}), ((TakesScreenshot) driver).getScreenshotAs(OutputType.BYTES));`]),
};
