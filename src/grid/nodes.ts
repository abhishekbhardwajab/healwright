import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { HEALWRIGHT_CAP } from './types.js';
import type { GridBrowser } from './catalog.js';

/**
 * Nodes do the real work behind the hub:
 *
 *  - LocalNode: starts a browser on this server. One WebDriver driver process
 *    (chromedriver / msedgedriver) per session, on a free loopback port, with
 *    the browser binary the client asked for. Each session gets its own
 *    profile and driver, so sessions never share state.
 *  - RelayNode: hands the session to another WebDriver server: an Appium
 *    server for Android/iOS apps, a Selenium node, a device lab or cloud.
 *    The hub still sees every command, so logs, quotas and the dashboard work
 *    the same.
 */

/** Another WebDriver server sessions can go to. From GRID_RELAYS (JSON array), plus APPIUM_URL for mobile. */
export interface RelayConfig {
  name: string;
  /** WebDriver URL, e.g. http://127.0.0.1:4723 or https://user:key@devices.example.com/wd/hub. */
  url: string;
  /** Capabilities that send a session here (case-insensitive match on each given key). Empty = only by name. */
  match?: { platformName?: string[]; browserName?: string[]; automationName?: string[] };
  /** Most sessions at once on this relay. */
  maxSessions?: number;
}

/** A session as a node runs it. */
export interface NodeSession {
  /** The node's own session id. */
  remoteId: string;
  /** URL of the session on the node: <node>/session/<remoteId>. */
  sessionUrl: string;
  /** Authorization header for the node (relays with credentials in the URL). */
  authHeader?: string;
  /** Capabilities the node returned. */
  capabilities: Record<string, unknown>;
  /** host:port of the browser's DevTools endpoint (local Chromium-family browsers), for video. */
  debuggerAddress?: string;
  /** Ends the session on the node and frees what it used. Never throws. */
  stop(): Promise<void>;
}

export interface StartOptions {
  headless: boolean;
  /** Extra browser flags (network guard, window size). */
  browserArgs?: string[];
  /** How long the node may take to create the session. */
  timeoutMs?: number;
}

export class NodeError extends Error {
  constructor(readonly status: number, readonly error: string, message: string) { super(message); }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
  });
}

/** Splits credentials out of a URL into an Authorization header. */
export function splitAuth(raw: string): { base: string; authHeader?: string } {
  const u = new URL(raw);
  let authHeader: string | undefined;
  if (u.username || u.password) {
    authHeader = 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
    u.username = ''; u.password = '';
  }
  return { base: u.toString().replace(/\/+$/, ''), authHeader };
}

/** Removes credentials from a URL, for display. */
export const displayUrl = (raw: string) => { try { return splitAuth(raw).base; } catch { return '(invalid URL)'; } };

/** POST /session on a WebDriver server; returns the id and capabilities or throws NodeError with the server's message. */
async function createSession(base: string, authHeader: string | undefined, capabilities: Record<string, unknown>, timeoutMs: number) {
  let res: Response;
  try {
    res = await fetch(`${base}/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...(authHeader ? { Authorization: authHeader } : {}) },
      body: JSON.stringify({ capabilities: { alwaysMatch: capabilities, firstMatch: [{}] } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const err = e as Error;
    throw new NodeError(500, 'session not created', `Cannot reach ${displayUrl(base)}: ${err.name === 'TimeoutError' ? `timed out after ${timeoutMs}ms` : (err.cause as Error)?.message ?? err.message}`);
  }
  const text = await res.text();
  let json: { value?: { sessionId?: string; capabilities?: Record<string, unknown>; error?: string; message?: string }; sessionId?: string } = {};
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  const v = json.value ?? {};
  if (!res.ok || v.error || !(v.sessionId ?? json.sessionId)) {
    throw new NodeError(res.status >= 400 ? res.status : 500, v.error ?? 'session not created', (v.message ?? (text.slice(0, 300) || `HTTP ${res.status}`)).split('\n')[0]);
  }
  return { remoteId: (v.sessionId ?? json.sessionId)!, capabilities: v.capabilities ?? {} };
}

async function deleteSession(url: string, authHeader?: string) {
  try { await fetch(url, { method: 'DELETE', headers: authHeader ? { Authorization: authHeader } : {}, signal: AbortSignal.timeout(15_000) }); } catch { /* already gone */ }
}

/** Capabilities the node sees: ours removed, nothing the server decides left to the client. */
export function stripHubCaps(caps: Record<string, unknown>): Record<string, unknown> {
  const out = { ...caps };
  delete out[HEALWRIGHT_CAP];
  for (const k of Object.keys(out)) if (k.startsWith('se:') || k.startsWith('selenoid:')) delete out[k];
  // WebDriver BiDi needs a WebSocket the hub does not proxy yet: clients fall back to classic WebDriver.
  delete out.webSocketUrl;
  return out;
}

const OPTIONS_KEY: Record<string, string> = { chrome: 'goog:chromeOptions', chromium: 'goog:chromeOptions', MicrosoftEdge: 'ms:edgeOptions' };
/** Browser flags clients may not set on a shared server: they would reach outside the session's sandbox or profile. */
const FORBIDDEN_ARGS = /^--(user-data-dir|remote-debugging-(port|address|pipe)|load-extension|disable-extensions-except|proxy-server|proxy-pac-url|host-resolver-rules|host-rules|enable-logging|log-file|utility-cmd-prefix|renderer-cmd-prefix|gpu-launcher|browser-subprocess-path|no-sandbox)(=|$)/i;

/**
 * The capabilities the local driver gets: the client's own browser options,
 * with the binary, headless mode and the server's flags filled in, and the
 * flags a shared server cannot allow removed.
 */
export function localCapabilities(b: GridBrowser, requested: Record<string, unknown>, opts: StartOptions, sandbox = process.env.GRID_CHROMIUM_SANDBOX === 'true' && process.getuid?.() !== 0): Record<string, unknown> {
  const caps = stripHubCaps(requested);
  const key = OPTIONS_KEY[b.browserName] ?? 'goog:chromeOptions';
  for (const k of Object.values(OPTIONS_KEY)) if (k !== key) delete caps[k];
  const given = (caps[key] && typeof caps[key] === 'object' ? caps[key] : {}) as Record<string, unknown>;
  const clientArgs = (Array.isArray(given.args) ? given.args : []).map(String).filter((a) => !FORBIDDEN_ARGS.test(a) && !/^--headless/.test(a));
  const args = [...clientArgs];
  if (opts.headless) args.push('--headless=new');
  // Like Playwright, browsers run without Chromium's own sandbox by default: it needs user
  // namespaces that many Linux hosts and containers block (Ubuntu 24.04 does for unbranded
  // builds). GRID_CHROMIUM_SANDBOX=true keeps it, where the host allows it and not as root.
  if (!sandbox) args.push('--no-sandbox');
  args.push('--disable-dev-shm-usage', ...(opts.browserArgs ?? []));
  if (!args.some((a) => a.startsWith('--window-size'))) args.push('--window-size=1366,768');
  const options: Record<string, unknown> = { ...given, binary: b.binary, args };
  // A debugger port the server picks: the video recorder attaches to it. Never one the client chose.
  delete options.debuggerAddress;
  delete options.extensions; // packed extensions run code with the browser's rights on a shared server
  caps[key] = options;
  caps.browserName = b.browserName === 'chromium' ? 'chrome' : b.browserName;
  delete caps.browserVersion; // the driver checks it against the binary; the hub already picked the binary
  return caps;
}

export class LocalNode {
  readonly name = 'local';
  constructor(private spawnDriver: typeof spawn = spawn) {}

  async start(b: GridBrowser, requested: Record<string, unknown>, opts: StartOptions): Promise<NodeSession> {
    const port = await freePort();
    let proc: ChildProcess;
    try {
      proc = this.spawnDriver(b.driver, [`--port=${port}`, ...(b.driverArgs ?? [])], { stdio: 'ignore' });
    } catch (e) {
      throw new NodeError(500, 'session not created', `Cannot start ${b.driver}: ${(e as Error).message}`);
    }
    let exited = false;
    proc.on('exit', () => { exited = true; });
    proc.on('error', () => { exited = true; });
    const base = `http://127.0.0.1:${port}`;
    const kill = () => { if (!exited) proc.kill(); };
    const deadline = Date.now() + 15_000;
    for (;;) {
      if (exited) throw new NodeError(500, 'session not created', `${b.driver} exited before it was ready`);
      try { const r = await fetch(`${base}/status`, { signal: AbortSignal.timeout(1000) }); if (r.ok) break; } catch { /* starting */ }
      if (Date.now() > deadline) { kill(); throw new NodeError(500, 'session not created', `${b.driver} did not start within 15 s`); }
      await new Promise((r) => setTimeout(r, 100));
    }
    try {
      // Headless sessions run in the lighter headless shell of the same build when there is one.
      const useShell = opts.headless && !!b.headlessBinary && process.env.GRID_HEADLESS_SHELL !== 'false';
      const { remoteId, capabilities } = await createSession(base, undefined, localCapabilities(useShell ? { ...b, binary: b.headlessBinary! } : b, requested, opts), opts.timeoutMs ?? 60_000);
      const key = OPTIONS_KEY[b.browserName] ?? 'goog:chromeOptions';
      const debuggerAddress = (capabilities[key] as { debuggerAddress?: string } | undefined)?.debuggerAddress;
      const sessionUrl = `${base}/session/${remoteId}`;
      return {
        remoteId, sessionUrl, capabilities, debuggerAddress,
        async stop() { await deleteSession(sessionUrl); kill(); },
      };
    } catch (e) {
      kill();
      throw e;
    }
  }
}

export class RelayNode {
  readonly base: string;
  readonly authHeader?: string;
  constructor(readonly config: RelayConfig) {
    const s = splitAuth(config.url);
    this.base = s.base;
    this.authHeader = s.authHeader;
  }
  get name() { return this.config.name; }

  /** Does this relay serve these capabilities (by its match rules)? */
  matches(caps: Record<string, unknown>): boolean {
    const m = this.config.match;
    if (!m) return false;
    const rules = Object.entries(m).filter(([, v]) => Array.isArray(v) && v.length) as Array<[string, string[]]>;
    if (!rules.length) return false;
    return rules.every(([k, allowed]) => {
      const got = caps[k === 'automationName' ? 'appium:automationName' : k] ?? caps[k];
      return typeof got === 'string' && allowed.some((a) => a.toLowerCase() === got.toLowerCase());
    });
  }

  async start(requested: Record<string, unknown>, opts: StartOptions): Promise<NodeSession> {
    const { remoteId, capabilities } = await createSession(this.base, this.authHeader, stripHubCaps(requested), opts.timeoutMs ?? 300_000);
    const sessionUrl = `${this.base}/session/${remoteId}`;
    const authHeader = this.authHeader;
    return { remoteId, sessionUrl, authHeader, capabilities, async stop() { await deleteSession(sessionUrl, authHeader); } };
  }
}

/** GRID_RELAYS (JSON array of RelayConfig), plus an "appium" relay for Android/iOS at APPIUM_URL when that is set. */
export function relaysFromEnv(env: NodeJS.ProcessEnv = process.env): RelayConfig[] {
  const out: RelayConfig[] = [];
  if (env.GRID_RELAYS) {
    let v: unknown;
    try { v = JSON.parse(env.GRID_RELAYS); } catch { throw new Error('GRID_RELAYS must be a JSON array of { name, url, match? }'); }
    if (!Array.isArray(v)) throw new Error('GRID_RELAYS must be a JSON array');
    v.forEach((r, i) => {
      const o = r as Partial<RelayConfig>;
      if (typeof o.name !== 'string' || !/^[\w.-]{1,40}$/.test(o.name) || typeof o.url !== 'string') throw new Error(`GRID_RELAYS[${i}] needs a name (letters, digits, - _ .) and a url`);
      try { new URL(o.url); } catch { throw new Error(`GRID_RELAYS[${i}].url is not a URL`); }
      out.push({ name: o.name, url: o.url, ...(o.match ? { match: o.match } : {}), ...(typeof o.maxSessions === 'number' ? { maxSessions: o.maxSessions } : {}) });
    });
  }
  if (env.APPIUM_URL && !out.some((r) => r.name === 'appium')) {
    out.push({ name: 'appium', url: env.APPIUM_URL, match: { platformName: ['android', 'ios'] } });
  }
  return out;
}
