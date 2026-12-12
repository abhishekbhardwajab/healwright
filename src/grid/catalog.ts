import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

/**
 * The browsers the grid can start on this server, each with the WebDriver
 * driver that controls it. A client picks one with the standard
 * capabilities: browserName ("chrome", "chromium", "MicrosoftEdge",
 * "firefox") and browserVersion ("158", "158.0.8127.88", "stable", "beta",
 * "latest"…).
 *
 * Default catalog: Playwright's Chromium, and Google Chrome / Microsoft Edge
 * (release channels) where installed, all driven by the chromedriver /
 * msedgedriver found on the machine. GRID_BROWSERS (JSON array of
 * GridBrowser) replaces it, e.g. to offer several Chrome for Testing versions
 * side by side, each with its own matching chromedriver:
 *
 *   GRID_BROWSERS='[{"browserName":"chrome","version":"131.0.6778.85","binary":"/browsers/chrome-131/chrome","driver":"/browsers/chrome-131/chromedriver"}]'
 */
export interface GridBrowser {
  /** W3C browserName clients ask for: chrome, chromium, MicrosoftEdge, firefox. */
  browserName: string;
  /** Exact version ("158.0.8127.88"). Filled in from the binary when absent. */
  version?: string;
  /** Release channel name clients may ask for as browserVersion (stable, beta, dev, canary). */
  channel?: string;
  binary: string;
  /** WebDriver executable (chromedriver, msedgedriver, geckodriver). */
  driver: string;
  /** Extra driver flags, e.g. ["--disable-build-check"] when the driver is a few versions off. */
  driverArgs?: string[];
  /** Shown in the dashboard. */
  label?: string;
  /**
   * The same build as a headless-only shell (Playwright's chromium-headless-shell). Headless
   * sessions use it when set: about half the CPU and memory of the full browser per session,
   * so a grid machine runs about twice as many sessions at the same speed (docs/PARALLEL.md).
   * GRID_HEADLESS_SHELL=false turns it off.
   */
  headlessBinary?: string;
}

/** Playwright's headless shell next to its full Chromium (same build number), if installed. */
export function headlessShellFor(chromiumPath: string, exists: (p: string) => boolean = existsSync): string | undefined {
  const m = /^(.*[\\/])chromium-(\d+)[\\/]/.exec(chromiumPath);
  if (!m) return undefined;
  const root = `${m[1]}chromium_headless_shell-${m[2]}`;
  const names: Record<string, string[]> = {
    linux: ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell'],
    darwin: ['chrome-headless-shell-mac-arm64/chrome-headless-shell', 'chrome-headless-shell-mac-x64/chrome-headless-shell', 'chrome-mac/headless_shell'],
    win32: ['chrome-headless-shell-win64/chrome-headless-shell.exe', 'chrome-win/headless_shell.exe'],
  };
  return (names[process.platform] ?? []).map((n) => path.join(root, n)).find((p) => exists(p));
}

const which = (cmd: string): string | undefined => {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const p = path.join(dir, process.platform === 'win32' ? `${cmd}.exe` : cmd);
    if (dir && existsSync(p)) return p;
  }
  return undefined;
};

/** chromedriver: CHROMEDRIVER, GitHub runners' CHROMEWEBDRIVER folder, or the PATH. */
export function findChromedriver(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.CHROMEDRIVER && existsSync(env.CHROMEDRIVER)) return env.CHROMEDRIVER;
  if (env.CHROMEWEBDRIVER) {
    const p = path.join(env.CHROMEWEBDRIVER, process.platform === 'win32' ? 'chromedriver.exe' : 'chromedriver');
    if (existsSync(p)) return p;
  }
  return which('chromedriver');
}

export function findEdgedriver(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.MSEDGEDRIVER && existsSync(env.MSEDGEDRIVER)) return env.MSEDGEDRIVER;
  if (env.EDGEWEBDRIVER) {
    const p = path.join(env.EDGEWEBDRIVER, process.platform === 'win32' ? 'msedgedriver.exe' : 'msedgedriver');
    if (existsSync(p)) return p;
  }
  return which('msedgedriver');
}

const versionCache = new Map<string, string | undefined>();
/** "Google Chrome 158.0.8127.88" -> "158.0.8127.88". Undefined when the binary cannot say (Windows GUI builds). */
export function binaryVersion(bin: string): string | undefined {
  if (versionCache.has(bin)) return versionCache.get(bin);
  let v: string | undefined;
  try {
    const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    v = /(\d+\.\d+\.\d+(?:\.\d+)?)/.exec(out)?.[1];
  } catch { v = undefined; }
  // Windows builds print nothing: the install folder has a folder (or .manifest) named after the version.
  if (!v) {
    try { v = readdirSync(path.dirname(bin)).map((f) => /^(\d+\.\d+\.\d+\.\d+)(\.manifest)?$/.exec(f)?.[1]).find(Boolean); } catch { v = undefined; }
  }
  versionCache.set(bin, v);
  return v;
}

const CHANNEL_BINARIES: Array<{ browserName: string; channel: string; label: string; paths: Partial<Record<NodeJS.Platform, string[]>> }> = [
  { browserName: 'chrome', channel: 'stable', label: 'Google Chrome', paths: { linux: ['/opt/google/chrome/chrome'], darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] } },
  { browserName: 'chrome', channel: 'beta', label: 'Google Chrome Beta', paths: { linux: ['/opt/google/chrome-beta/chrome'], darwin: ['/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta'] } },
  { browserName: 'chrome', channel: 'dev', label: 'Google Chrome Dev', paths: { linux: ['/opt/google/chrome-unstable/chrome'], darwin: ['/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev'] } },
  { browserName: 'MicrosoftEdge', channel: 'stable', label: 'Microsoft Edge', paths: { linux: ['/opt/microsoft/msedge/msedge'], darwin: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'] } },
  { browserName: 'MicrosoftEdge', channel: 'beta', label: 'Microsoft Edge Beta', paths: { linux: ['/opt/microsoft/msedge-beta/msedge'], darwin: ['/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta'] } },
  { browserName: 'MicrosoftEdge', channel: 'dev', label: 'Microsoft Edge Dev', paths: { linux: ['/opt/microsoft/msedge-dev/msedge'], darwin: ['/Applications/Microsoft Edge Dev.app/Contents/MacOS/Microsoft Edge Dev'] } },
];

/** Parses GRID_BROWSERS. Throws with a readable message on bad JSON or missing fields. */
export function parseCatalog(json: string): GridBrowser[] {
  let v: unknown;
  try { v = JSON.parse(json); } catch { throw new Error('GRID_BROWSERS must be a JSON array of { browserName, binary, driver, version?, channel? }'); }
  if (!Array.isArray(v)) throw new Error('GRID_BROWSERS must be a JSON array');
  return v.map((b, i) => {
    const o = b as Partial<GridBrowser>;
    if (typeof o.browserName !== 'string' || typeof o.binary !== 'string' || typeof o.driver !== 'string') throw new Error(`GRID_BROWSERS[${i}] needs browserName, binary and driver`);
    return { browserName: o.browserName, binary: o.binary, driver: o.driver, ...(typeof o.version === 'string' ? { version: o.version } : {}), ...(typeof o.channel === 'string' ? { channel: o.channel } : {}), ...(Array.isArray(o.driverArgs) ? { driverArgs: o.driverArgs.map(String) } : {}), ...(typeof o.label === 'string' ? { label: o.label } : {}), ...(typeof o.headlessBinary === 'string' ? { headlessBinary: o.headlessBinary } : {}) };
  });
}

/** The browsers this machine offers. */
export function detectCatalog(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = existsSync): GridBrowser[] {
  if (env.GRID_BROWSERS) return parseCatalog(env.GRID_BROWSERS);
  const out: GridBrowser[] = [];
  const cd = findChromedriver(env);
  const ed = findEdgedriver(env);
  if (cd) {
    let pw: string | undefined;
    try { pw = chromium.executablePath(); } catch { pw = undefined; }
    // A driver a few versions off its browser usually works: let it start, the dashboard shows both versions.
    if (pw && exists(pw)) {
      const shell = env.GRID_HEADLESS_SHELL === 'false' ? undefined : headlessShellFor(pw, exists);
      out.push({ browserName: 'chromium', label: "Chromium (Playwright's build)", binary: pw, driver: cd, driverArgs: ['--disable-build-check'], ...(shell ? { headlessBinary: shell } : {}) });
    }
    for (const c of CHANNEL_BINARIES.filter((x) => x.browserName === 'chrome')) {
      const bin = (c.paths[process.platform] ?? []).find((p) => exists(p));
      if (bin) out.push({ browserName: 'chrome', channel: c.channel, label: c.label, binary: bin, driver: cd, driverArgs: ['--disable-build-check'] });
    }
  }
  if (ed) {
    for (const c of CHANNEL_BINARIES.filter((x) => x.browserName === 'MicrosoftEdge')) {
      const bin = (c.paths[process.platform] ?? []).find((p) => exists(p));
      if (bin) out.push({ browserName: 'MicrosoftEdge', channel: c.channel, label: c.label, binary: bin, driver: ed, driverArgs: ['--disable-build-check'] });
    }
  }
  return out;
}

/** Fills in versions by asking each binary (once). */
export function withVersions(list: GridBrowser[]): GridBrowser[] {
  return list.map((b) => (b.version ? b : { ...b, version: binaryVersion(b.binary) }));
}

/** Names clients use for the same browser. */
const ALIASES: Record<string, string[]> = {
  chrome: ['chrome', 'googlechrome', 'google chrome'],
  chromium: ['chromium'],
  MicrosoftEdge: ['microsoftedge', 'msedge', 'edge'],
  firefox: ['firefox'],
};
const canonical = (name: string) => Object.entries(ALIASES).find(([, a]) => a.includes(name.toLowerCase()))?.[0] ?? name;

/**
 * Picks the browser for a session. No browserName: the first browser.
 * "chrome" also matches Playwright's Chromium when no branded Chrome is
 * installed. browserVersion: absent, "latest" or "stable" (the stable
 * channel, else the newest), a channel name, or a version prefix ("158",
 * "158.0.8127"). Returns an error message listing what is available otherwise.
 */
export function pickBrowser(list: GridBrowser[], browserName?: string, browserVersion?: string): { browser: GridBrowser } | { error: string } {
  const want = browserName ? canonical(browserName) : undefined;
  let pool = want ? list.filter((b) => canonical(b.browserName) === want) : list;
  if (!pool.length && want === 'chrome') pool = list.filter((b) => b.browserName === 'chromium');
  if (!pool.length && want === 'chromium') pool = list.filter((b) => b.browserName === 'chrome');
  const available = list.map((b) => `${b.browserName} ${b.version ?? '?'}${b.channel ? ` (${b.channel})` : ''}`).join(', ') || 'none';
  if (!pool.length) return { error: `No ${browserName} on this grid. Available: ${available}` };
  const v = (browserVersion ?? '').trim().toLowerCase();
  const byNewest = [...pool].sort((a, b) => cmpVersion(b.version, a.version));
  if (!v || v === 'latest' || v === 'stable' || v === '*') {
    return { browser: pool.find((b) => b.channel === 'stable') ?? (v === 'stable' ? undefined : byNewest[0]) ?? byNewest[0] };
  }
  const ch = pool.find((b) => b.channel?.toLowerCase() === v);
  if (ch) return { browser: ch };
  const m = /^latest-(\d+)$/.exec(v);
  if (m) {
    const majors = [...new Set(byNewest.map((b) => major(b.version)).filter((x): x is number => x !== undefined))];
    const target = majors[Number(m[1])];
    const hit = target === undefined ? undefined : byNewest.find((b) => major(b.version) === target);
    if (hit) return { browser: hit };
  }
  const hit = byNewest.find((b) => b.version && (b.version === v || b.version.startsWith(`${v}.`)));
  if (hit) return { browser: hit };
  return { error: `No ${browserName ?? 'browser'} ${browserVersion} on this grid. Available: ${available}` };
}

const major = (v?: string) => (v ? Number(v.split('.')[0]) : undefined);
function cmpVersion(a?: string, b?: string): number {
  const pa = (a ?? '0').split('.').map(Number);
  const pb = (b ?? '0').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] ?? 0) - (pb[i] ?? 0); if (d) return d; }
  return 0;
}

/** ffmpeg for session videos: FFMPEG_PATH, the PATH, or the one Playwright ships. */
export function findFfmpeg(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.FFMPEG_PATH && existsSync(env.FFMPEG_PATH)) return env.FFMPEG_PATH;
  const onPath = which('ffmpeg');
  if (onPath) return onPath;
  const roots = [env.PLAYWRIGHT_BROWSERS_PATH, path.join(env.HOME ?? '', '.cache/ms-playwright'), path.join(env.LOCALAPPDATA ?? '', 'ms-playwright'), path.join(env.HOME ?? '', 'Library/Caches/ms-playwright')].filter((x): x is string => !!x);
  for (const root of roots) {
    let dirs: string[] = [];
    try { dirs = readdirSync(root).filter((d) => d.startsWith('ffmpeg')).sort().reverse(); } catch { continue; }
    for (const d of dirs) {
      for (const f of ['ffmpeg-linux', 'ffmpeg-mac', 'ffmpeg-win64.exe']) {
        const p = path.join(root, d, f);
        if (existsSync(p)) return p;
      }
    }
  }
  return undefined;
}
