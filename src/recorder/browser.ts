import { existsSync } from 'node:fs';
import { chromium, firefox, webkit, type Browser, type BrowserType } from 'playwright';
import { BROWSER_NAMES, type BrowserName } from '../model/actions.js';

export { BROWSER_NAMES, type BrowserName };

const TYPES: Record<BrowserName, BrowserType> = { chromium, firefox, webkit };
const LABELS: Record<BrowserName, string> = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit (Safari)' };

export function isBrowserName(v: unknown): v is BrowserName {
  return typeof v === 'string' && (BROWSER_NAMES as readonly string[]).includes(v);
}

export function browserLabel(b: BrowserName | undefined): string {
  return LABELS[b ?? 'chromium'];
}

/**
 * Parses a browser list such as "chromium,firefox" or "all". Throws on an
 * unknown name. Duplicates are dropped and the order is kept.
 */
export function parseBrowsers(v: string | string[] | undefined): BrowserName[] {
  const parts = (Array.isArray(v) ? v : [v ?? '']).flatMap((s) => s.split(/[\s,]+/)).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!parts.length) return ['chromium'];
  const out: BrowserName[] = [];
  for (const p of parts) {
    const names: string[] = p === 'all' ? [...BROWSER_NAMES] : [p === 'safari' ? 'webkit' : p === 'chrome' ? 'chromium' : p];
    for (const n of names) {
      if (!isBrowserName(n)) throw new Error(`Unknown browser "${p}". Use chromium, firefox, webkit or all.`);
      if (!out.includes(n)) out.push(n);
    }
  }
  return out;
}

export interface BrowserInfo { name: BrowserName; label: string; installed: boolean }

/** Which engines have their Playwright build installed on this machine. */
export function browserInfo(): BrowserInfo[] {
  return BROWSER_NAMES.map((name) => {
    let installed = false;
    try { installed = existsSync(TYPES[name].executablePath()); } catch { installed = false; }
    return { name, label: LABELS[name], installed };
  });
}

export function browserInstalled(name: BrowserName): boolean {
  return browserInfo().find((b) => b.name === name)!.installed;
}

const browsers = new Map<string, Promise<Browser>>();

/**
 * One browser process per engine and kind per server; isolation is per
 * BrowserContext (separate cookies, storage, cache) which is created per
 * recording session and per execution and always closed afterwards.
 *
 * - headless: the default. The studio streams it into its own browser view.
 * - headed:   a real, visible window on the machine running the studio
 *             ("live browser" mode). Used when a session or run asks for it, or
 *             for everything when HEADED is set.
 */
export function getBrowser(opts: { headed?: boolean; browser?: BrowserName } = {}): Promise<Browser> {
  const name = opts.browser ?? 'chromium';
  const headed = !!(opts.headed || process.env.HEADED);
  const key = `${name}:${headed ? 'headed' : 'headless'}`;
  let p = browsers.get(key);
  if (!p) {
    p = launch(name, headed).then((b) => {
      b.on('disconnected', () => { if (browsers.get(key) === p) browsers.delete(key); });
      return b;
    });
    p.catch(() => { if (browsers.get(key) === p) browsers.delete(key); });
    browsers.set(key, p);
  }
  return p;
}

/** A visible window can be opened (always on macOS/Windows; on Linux only with a display). */
export function liveBrowserAvailable(): boolean {
  return process.platform !== 'linux' || !!process.env.DISPLAY || !!process.env.WAYLAND_DISPLAY;
}

async function launch(name: BrowserName, headed: boolean): Promise<Browser> {
  if (headed && !liveBrowserAvailable()) {
    throw new Error('Live browser needs a display. Run the studio on your desktop, or start it with "xvfb-run npm start" on a server.');
  }
  if (name !== 'chromium' && !browserInstalled(name)) {
    throw new Error(`${LABELS[name]} is not installed on this machine. Install it with "npx playwright install --with-deps ${name}".`);
  }
  return TYPES[name].launch({
    headless: !headed,
    ...(name === 'chromium' ? { args: ['--disable-dev-shm-usage'] } : {}),
  });
}

export async function closeBrowser() {
  const all = [...browsers.values()];
  browsers.clear();
  for (const p of all) {
    const b = await p.catch(() => null);
    await b?.close().catch(() => {});
  }
}
