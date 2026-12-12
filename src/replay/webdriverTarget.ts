import type { BrowserName, ExecutionOptions, TestCase, WebDriverTarget } from '../model/actions.js';

/**
 * Which WebDriver servers web tests may replay on.
 *
 * Like the app driver list, a server is never dialled just because a run
 * request names it: the studio only uses servers an admin listed in
 * WEBDRIVER_URL / WEBDRIVER_ALLOWED_URLS (credentials for a remote grid go in
 * those variables). The CLI passes the server given on its command line.
 */
export function allowedWebDriverUrls(env: NodeJS.ProcessEnv = process.env): string[] {
  const list = [env.WEBDRIVER_URL ?? '', ...(env.WEBDRIVER_ALLOWED_URLS ?? '').split(',')].map((s) => s.trim()).filter(Boolean);
  return [...new Set(list)];
}

/** scheme://host/path without credentials, query or trailing slash. */
export function webDriverOrigin(u: string): string {
  const x = new URL(u);
  if (x.protocol !== 'http:' && x.protocol !== 'https:') throw new Error(`WebDriver URL must be http(s): ${x.protocol}`);
  return `${x.protocol}//${x.host}${x.pathname.replace(/\/+$/, '')}`;
}

/** The allowed server (with its credentials) for a requested credential-free URL. */
export function resolveWebDriverUrl(requested: string | undefined, allowed: string[]): string {
  if (!allowed.length) throw new Error('No WebDriver server is configured. Set WEBDRIVER_URL (or pass --webdriver-url to the CLI).');
  if (!requested) return allowed[0];
  let want: string;
  try { want = webDriverOrigin(requested); } catch (e) { throw new Error(`Invalid WebDriver URL: ${(e as Error).message}`); }
  const hit = allowed.find((a) => { try { return webDriverOrigin(a) === want; } catch { return false; } });
  if (!hit) throw new Error(`WebDriver server ${want} is not allowed here. Ask an admin to add it to WEBDRIVER_ALLOWED_URLS.`);
  return hit;
}

/** Credential-free server URLs, safe to show. */
export function webDriverServersForDisplay(env: NodeJS.ProcessEnv = process.env): string[] {
  return allowedWebDriverUrls(env).map((u) => { try { return webDriverOrigin(u); } catch { return u; } });
}

/** W3C browserName -> the browser family run history keys runs by. */
export function browserFamily(browserName: string | undefined): BrowserName {
  const b = (browserName ?? 'chrome').toLowerCase();
  if (b.includes('firefox')) return 'firefox';
  if (b.includes('safari') || b.includes('webkit')) return 'webkit';
  return 'chromium';
}

const HEADLESS: Record<string, { key: string; arg: string }> = {
  chrome: { key: 'goog:chromeOptions', arg: '--headless=new' },
  chromium: { key: 'goog:chromeOptions', arg: '--headless=new' },
  microsoftedge: { key: 'ms:edgeOptions', arg: '--headless=new' },
  msedge: { key: 'ms:edgeOptions', arg: '--headless=new' },
  firefox: { key: 'moz:firefoxOptions', arg: '-headless' },
};

/**
 * New-session capabilities for a web test: browser, version and platform from
 * the target, headless by default (Chrome, Edge, Firefox), prompts left open
 * so the engine answers them the way they were recorded, and the test's name
 * for grids that show it. Capabilities in the target win.
 */
export function webDriverCapabilities(test: Pick<TestCase, 'name'>, target: WebDriverTarget = {}, opts: Pick<ExecutionOptions, 'headless'> = {}): Record<string, unknown> {
  const caps: Record<string, unknown> = {
    browserName: target.browserName || 'chrome',
    ...(target.browserVersion ? { browserVersion: target.browserVersion } : {}),
    ...(target.platformName ? { platformName: target.platformName } : {}),
    unhandledPromptBehavior: 'ignore',
    'healwright:options': { name: test.name },
  };
  const extra = { ...(target.capabilities ?? {}) };
  const h = HEADLESS[String(caps.browserName).toLowerCase()];
  if (h && opts.headless !== false) {
    const vendor = { ...((extra[h.key] as Record<string, unknown> | undefined) ?? {}) };
    const args = Array.isArray(vendor.args) ? [...(vendor.args as string[])] : [];
    if (!args.some((a) => /^-?-headless/.test(a))) args.push(h.arg);
    extra[h.key] = { ...vendor, args };
  }
  return { ...caps, ...extra };
}

/** Vendor option blocks that can point a local driver at another binary, profile or debugger. */
const LOCAL_BROWSER_OPTIONS = /^(goog|ms|moz|safari|webkit|wpe|se|appium|healwright):/i;
const SAFE_W3C = new Set(['acceptInsecureCerts', 'pageLoadStrategy', 'timeouts', 'strictFileInteractability']);

/**
 * Checks a WebDriver target sent to the studio by a user. The server decides
 * which servers exist; a user picks one and a browser. Capabilities that
 * configure the browser binary itself (goog:chromeOptions and friends: binary,
 * args, extensions) are refused, because on a server that runs a local driver
 * they would run programs on that server. Options for a remote cloud
 * ("<vendor>:options") pass through.
 */
export function checkStudioWebDriverTarget(raw: unknown): WebDriverTarget {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('webdriver must be an object');
  const t = raw as Record<string, unknown>;
  const str = (k: string, max = 200) => {
    const v = t[k];
    if (v === undefined || v === '') return undefined;
    if (typeof v !== 'string' || v.length > max || /[\r\n]/.test(v)) throw new Error(`webdriver.${k} must be a short string`);
    return v;
  };
  const out: WebDriverTarget = {};
  const url = str('url', 2000); if (url) out.url = url;
  const browserName = str('browserName'); if (browserName) out.browserName = browserName;
  const browserVersion = str('browserVersion'); if (browserVersion) out.browserVersion = browserVersion;
  const platformName = str('platformName'); if (platformName) out.platformName = platformName;
  if (t.capabilities !== undefined) {
    const c = t.capabilities;
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('webdriver.capabilities must be an object');
    if (JSON.stringify(c).length > 20_000) throw new Error('webdriver.capabilities is too large');
    for (const k of Object.keys(c)) {
      if (LOCAL_BROWSER_OPTIONS.test(k)) throw new Error(`Capability ${k} cannot be set from the studio; set it on the grid, or run from the CLI`);
      if (!k.includes(':') && !SAFE_W3C.has(k)) throw new Error(`Capability ${k} cannot be set here; use browserName, browserVersion and platformName`);
    }
    out.capabilities = c as Record<string, unknown>;
  }
  return out;
}
