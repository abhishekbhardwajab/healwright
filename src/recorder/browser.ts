import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium, firefox, webkit, type Browser, type BrowserType } from 'playwright';
import { BROWSER_CHANNELS, BROWSER_NAMES, type BrowserChannel, type BrowserName } from '../model/actions.js';

export { BROWSER_CHANNELS, BROWSER_NAMES, type BrowserChannel, type BrowserName };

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

const CHANNEL_LABELS: Record<BrowserChannel, string> = {
  chrome: 'Google Chrome', 'chrome-beta': 'Google Chrome Beta', 'chrome-dev': 'Google Chrome Dev', 'chrome-canary': 'Google Chrome Canary',
  msedge: 'Microsoft Edge', 'msedge-beta': 'Microsoft Edge Beta', 'msedge-dev': 'Microsoft Edge Dev', 'msedge-canary': 'Microsoft Edge Canary',
};

export function isBrowserChannel(v: unknown): v is BrowserChannel {
  return typeof v === 'string' && (BROWSER_CHANNELS as readonly string[]).includes(v);
}

export function channelLabel(c: BrowserChannel): string {
  return CHANNEL_LABELS[c];
}

/**
 * Where each channel is installed, per OS (the locations Chrome and Edge
 * installers use, which are also where Playwright looks for them).
 */
export function channelPaths(c: BrowserChannel, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === 'linux') {
    return [({
      chrome: '/opt/google/chrome/chrome', 'chrome-beta': '/opt/google/chrome-beta/chrome', 'chrome-dev': '/opt/google/chrome-unstable/chrome', 'chrome-canary': '/opt/google/chrome-canary/chrome',
      msedge: '/opt/microsoft/msedge/msedge', 'msedge-beta': '/opt/microsoft/msedge-beta/msedge', 'msedge-dev': '/opt/microsoft/msedge-dev/msedge', 'msedge-canary': '/opt/microsoft/msedge-canary/msedge',
    } as Record<BrowserChannel, string>)[c]];
  }
  if (platform === 'darwin') {
    const app = ({
      chrome: 'Google Chrome', 'chrome-beta': 'Google Chrome Beta', 'chrome-dev': 'Google Chrome Dev', 'chrome-canary': 'Google Chrome Canary',
      msedge: 'Microsoft Edge', 'msedge-beta': 'Microsoft Edge Beta', 'msedge-dev': 'Microsoft Edge Dev', 'msedge-canary': 'Microsoft Edge Canary',
    } as Record<BrowserChannel, string>)[c];
    return [`/Applications/${app}.app/Contents/MacOS/${app}`];
  }
  if (platform === 'win32') {
    const rel = ({
      chrome: 'Google\\Chrome\\Application\\chrome.exe', 'chrome-beta': 'Google\\Chrome Beta\\Application\\chrome.exe', 'chrome-dev': 'Google\\Chrome Dev\\Application\\chrome.exe', 'chrome-canary': 'Google\\Chrome SxS\\Application\\chrome.exe',
      msedge: 'Microsoft\\Edge\\Application\\msedge.exe', 'msedge-beta': 'Microsoft\\Edge Beta\\Application\\msedge.exe', 'msedge-dev': 'Microsoft\\Edge Dev\\Application\\msedge.exe', 'msedge-canary': 'Microsoft\\Edge SxS\\Application\\msedge.exe',
    } as Record<BrowserChannel, string>)[c];
    return [env.LOCALAPPDATA, env.PROGRAMFILES, env['PROGRAMFILES(X86)']].filter((d): d is string => !!d).map((d) => path.win32.join(d, rel));
  }
  return [];
}

export interface ChannelInfo { channel: BrowserChannel; label: string; installed: boolean }

/** Which branded browsers are installed on this machine. */
export function channelInfo(exists: (p: string) => boolean = existsSync, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): ChannelInfo[] {
  return BROWSER_CHANNELS.map((channel) => ({ channel, label: CHANNEL_LABELS[channel], installed: channelPaths(channel, platform, env).some((p) => exists(p)) }));
}

export function channelInstalled(c: BrowserChannel): boolean {
  return channelInfo().find((x) => x.channel === c)!.installed;
}

/** Install hint for a missing channel. */
export function channelInstallHint(c: BrowserChannel): string {
  return `${CHANNEL_LABELS[c]} is not installed on this machine. Install it, or run "npx playwright install ${c}" (stable and beta channels).`;
}

let pwVersion: string | undefined;
/** Version of the Playwright library replays run on (e.g. "1.63.0"). */
export function playwrightVersion(): string {
  if (pwVersion) return pwVersion;
  try {
    const require = createRequire(import.meta.url);
    pwVersion = (require('playwright/package.json') as { version: string }).version;
  } catch { pwVersion = 'unknown'; }
  return pwVersion;
}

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
export function getBrowser(opts: { headed?: boolean; browser?: BrowserName; channel?: BrowserChannel } = {}): Promise<Browser> {
  const name = opts.browser ?? 'chromium';
  const channel = name === 'chromium' ? opts.channel : undefined;
  const headed = !!(opts.headed || process.env.HEADED);
  const key = `${name}${channel ? `@${channel}` : ''}:${headed ? 'headed' : 'headless'}`;
  let p = browsers.get(key);
  if (!p) {
    p = launch(name, headed, channel).then((b) => {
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

async function launch(name: BrowserName, headed: boolean, channel?: BrowserChannel): Promise<Browser> {
  if (headed && !liveBrowserAvailable()) {
    throw new Error('Live browser needs a display. Run the studio on your desktop, or start it with "xvfb-run npm start" on a server.');
  }
  if (channel && !channelInstalled(channel)) throw new Error(channelInstallHint(channel));
  if (name !== 'chromium' && !browserInstalled(name)) {
    throw new Error(`${LABELS[name]} is not installed on this machine. Install it with "npx playwright install --with-deps ${name}".`);
  }
  return TYPES[name].launch({
    headless: !headed,
    ...(channel ? { channel } : {}),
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
