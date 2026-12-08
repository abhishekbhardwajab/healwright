import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { assertRequestAllowed, type BrowserNetworkPolicy } from '../net/browserGuard.js';
import type { GridHub, HubCaller } from './hub.js';

/**
 * Playwright connect: `chromium.connect('ws://<studio>/playwright')` from
 * Playwright in any language (JavaScript/TypeScript, Python, Java, .NET).
 *
 * Playwright needs the server's version to match the client's (major.minor).
 * The gateway reads the client's version from its User-Agent and hands the
 * connection to a Playwright server of that version: the one healwright
 * ships, started on first use, or one configured in GRID_PLAYWRIGHT_SERVERS
 * (a local playwright-core install, or the address of a `playwright
 * run-server` elsewhere, e.g. the official Docker image of that version).
 *
 * Every connection is a grid session: it takes a slot (limits, queue), shows
 * in the dashboard with a log of Playwright calls (typed text masked), is
 * checked against the browser network policy on page.goto, and ends on idle,
 * time-out or a stop from the dashboard.
 */

export const PLAYWRIGHT_PATH = '/playwright';

/** "Playwright/1.65.2 (x64; ubuntu 24.04) python/3.13" -> "1.65". */
export function clientVersion(ua: string | undefined): string | undefined {
  const m = /Playwright\/(\d+)\.(\d+)/.exec(ua ?? '');
  return m ? `${m[1]}.${m[2]}` : undefined;
}

const require = createRequire(import.meta.url);
/** The bundled Playwright: version and its CLI (which has `run-server`). */
export function bundledPlaywright(): { version: string; cli: string } {
  const pkg = require.resolve('playwright-core/package.json');
  const version = (JSON.parse(readFileSync(pkg, 'utf8')) as { version: string }).version;
  return { version, cli: path.join(path.dirname(pkg), 'cli.js') };
}

/** GRID_PLAYWRIGHT_SERVERS='{"1.65":"/opt/pw-1.65/node_modules/playwright-core/cli.js","1.60":"ws://pw-160:3000/"}' */
export function playwrightServersFromEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (!env.GRID_PLAYWRIGHT_SERVERS) return {};
  let v: unknown;
  try { v = JSON.parse(env.GRID_PLAYWRIGHT_SERVERS); } catch { throw new Error('GRID_PLAYWRIGHT_SERVERS must be a JSON object: {"1.65": "<path to playwright-core/cli.js or ws:// address>"}'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('GRID_PLAYWRIGHT_SERVERS must be a JSON object');
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!/^\d+\.\d+$/.test(k) || typeof val !== 'string') throw new Error(`GRID_PLAYWRIGHT_SERVERS: "${k}" must be a version like "1.65" with a path or ws:// address`);
    out[k] = val;
  }
  return out;
}

interface Running { url: string; proc?: ChildProcess; ready: Promise<string> }

/** Playwright servers by version (major.minor), started when first needed. */
export class PlaywrightServers {
  private targets: Record<string, string>;
  private running = new Map<string, Running>();
  readonly bundled: string;

  constructor(extra: Record<string, string> = {}) {
    const b = bundledPlaywright();
    this.bundled = b.version.split('.').slice(0, 2).join('.');
    this.targets = { [this.bundled]: b.cli, ...extra };
  }

  versions(): string[] { return Object.keys(this.targets).sort((a, b) => Number(b.split('.')[1]) - Number(a.split('.')[1])); }
  has(v: string) { return v in this.targets; }

  /** ws:// address of the server for this version. */
  url(v: string): Promise<string> {
    const target = this.targets[v];
    if (!target) return Promise.reject(new Error(`No Playwright ${v} on this grid`));
    if (/^wss?:\/\//.test(target)) return Promise.resolve(target);
    const r = this.running.get(v);
    if (r && (!r.proc || r.proc.exitCode === null)) return r.ready;
    const proc = spawn(process.execPath, [target, 'run-server', '--host', '127.0.0.1', '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PW_TEST_SCREENSHOT_NO_FONTS_READY: process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY } });
    const ready = new Promise<string>((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => { proc.kill(); reject(new Error(`Playwright ${v} server did not start: ${out.slice(-300)}`)); }, 20_000);
      const on = (d: Buffer) => {
        out += d;
        const m = /Listening on (ws:\/\/[^\s]+)/.exec(out);
        if (m) { clearTimeout(timer); resolve(m[1].replace('0.0.0.0', '127.0.0.1').replace('[::]', '127.0.0.1')); }
      };
      proc.stdout!.on('data', on);
      proc.stderr!.on('data', on);
      proc.on('exit', (code) => { clearTimeout(timer); this.running.delete(v); reject(new Error(`Playwright ${v} server exited (${code}): ${out.slice(-300)}`)); });
      proc.on('error', (e) => { clearTimeout(timer); this.running.delete(v); reject(e); });
    });
    ready.catch(() => {});
    this.running.set(v, { url: '', proc, ready });
    return ready;
  }

  close() {
    for (const r of this.running.values()) r.proc?.kill();
    this.running.clear();
  }
}

/** Calls that are plumbing, not test steps: not logged. */
const QUIET = new Set(['initialize', 'waitForEventInfo', 'updateSubscription', 'ping', 'setDefaultTimeoutNoReply', 'setDefaultNavigationTimeoutNoReply', 'addInitScript', 'exposeBinding', 'setNetworkInterceptionPatterns', 'harOpen', 'harClose', 'tracingGroup', 'tracingGroupEnd', 'disposeTracing', 'stop', 'dispose', 'clockUninstall']);
const NAMES: Record<string, string> = {
  goto: 'Open URL', reload: 'Reload', goBack: 'Back', goForward: 'Forward', click: 'Click', dblclick: 'Double-click', tap: 'Tap', fill: 'Fill', type: 'Type',
  press: 'Press', check: 'Check', uncheck: 'Uncheck', selectOption: 'Select option', setInputFiles: 'Upload file', hover: 'Hover', dragAndDrop: 'Drag and drop',
  newContext: 'New context', newPage: 'New page', screenshot: 'Screenshot', evaluateExpression: 'Run script', evaluateExpressionHandle: 'Run script',
  waitForSelector: 'Wait for element', expect: 'Expect', close: 'Close', textContent: 'Get text', innerText: 'Get text', innerHTML: 'Get HTML',
  inputValue: 'Get value', getAttribute: 'Get attribute', isVisible: 'Is visible', isHidden: 'Is hidden', isEnabled: 'Is enabled', isChecked: 'Is checked',
  querySelector: 'Find element', querySelectorAll: 'Find elements', queryCount: 'Count', title: 'Get title', waitForTimeout: 'Wait', setContent: 'Set content',
  launch: 'Launch browser', newBrowserCDPSession: 'CDP session', keyboardPress: 'Press key', keyboardType: 'Type', keyboardInsertText: 'Type', mouseClick: 'Mouse click',
  mouseMove: 'Mouse move', setViewportSize: 'Set viewport', route: 'Route', addCookies: 'Add cookies', storageState: 'Get storage state',
};

/** Name and safe detail of a Playwright protocol call. Typed text, cookies and script bodies are not logged in full. */
export function describeCall(method: string, guid: string, params: Record<string, unknown> | undefined, apiName?: string): { name: string; detail?: string } {
  const p = params ?? {};
  const short = (s: unknown, n = 120) => { const v = String(s ?? '').replace(/\s+/g, ' ').trim(); return v.length > n ? `${v.slice(0, n)}…` : v; };
  const chars = (s: unknown) => `${[...String(s ?? '')].length} characters`;
  const name = NAMES[method] ?? (apiName ? apiName : `${guid.split('@')[0]}.${method}`);
  let detail: string | undefined;
  if (method === 'goto') { try { const u = new URL(String(p.url)); u.username = ''; u.password = ''; detail = u.toString(); } catch { detail = short(p.url); } }
  else if (method === 'fill' || method === 'type' || method === 'keyboardType' || method === 'keyboardInsertText') detail = `${p.selector ? `${short(p.selector, 80)} · ` : ''}${chars(p.value ?? p.text)}`;
  else if (method === 'press' || method === 'keyboardPress') detail = `${p.selector ? `${short(p.selector, 80)} · ` : ''}${short(p.key, 30)}`;
  else if (method === 'expect') detail = `${short(p.selector, 80)} ${short(p.expression, 40)}${p.isNot ? ' (not)' : ''}`;
  else if (method === 'evaluateExpression' || method === 'evaluateExpressionHandle') detail = short(p.expression, 80);
  else if (method === 'addCookies') detail = `${Array.isArray(p.cookies) ? p.cookies.length : 0} cookie(s)`;
  else if (typeof p.selector === 'string') detail = short(p.selector, 120);
  else if (method === 'newContext' && p.viewport) detail = short(JSON.stringify(p.viewport), 60);
  return { name, detail };
}

/** Launch options a client may choose. The Playwright server drops the rest (args, executablePath…) itself too. */
export function safeLaunchOptions(raw: string | undefined): Record<string, unknown> {
  let o: Record<string, unknown> = {};
  try { const v = JSON.parse(raw ?? '{}'); if (v && typeof v === 'object' && !Array.isArray(v)) o = v; } catch { /* default */ }
  const out: Record<string, unknown> = {};
  if (typeof o.channel === 'string' && /^(chrome|msedge)(-(beta|dev|canary))?$/.test(o.channel)) out.channel = o.channel;
  if (typeof o.headless === 'boolean') out.headless = process.platform === 'linux' && !process.env.DISPLAY ? true : o.headless;
  if (typeof o.slowMo === 'number' && o.slowMo >= 0) out.slowMo = Math.min(o.slowMo, 5000);
  if (typeof o.timeout === 'number' && o.timeout >= 0) out.timeout = Math.min(o.timeout, 180_000);
  return out;
}

export interface GatewayDeps {
  hub: GridHub;
  servers: PlaywrightServers;
  network?: BrowserNetworkPolicy;
}

type Json = { id?: number; guid?: string; method?: string; params?: Record<string, unknown>; metadata?: { apiName?: string; internal?: boolean; title?: string }; result?: unknown; error?: { error?: { message?: string } } };

export class PlaywrightGateway {
  private wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024, perMessageDeflate: false });
  constructor(private d: GatewayDeps) {}

  /** Refuses an upgrade with an HTTP status and a message Playwright shows to the user. */
  static refuse(socket: Duplex, status: number, message: string) {
    const reason = { 401: 'Unauthorized', 403: 'Forbidden', 428: 'Precondition Required', 429: 'Too Many Requests', 503: 'Service Unavailable' }[status] ?? 'Bad Request';
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${message}`);
  }

  async handle(req: IncomingMessage, socket: Duplex, head: Buffer, caller: HubCaller): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    const v = clientVersion(req.headers['user-agent']);
    const versions = this.d.servers.versions();
    if (!v) return PlaywrightGateway.refuse(socket, 428, `Connect with a Playwright client (browserType.connect). This grid runs Playwright ${versions.join(', ')}.`);
    if (!this.d.servers.has(v)) return PlaywrightGateway.refuse(socket, 428, `Playwright ${v} is not on this grid. It runs Playwright ${versions.join(', ')}: install that version in your project (e.g. npm i -D @playwright/test@${versions[0]}.x, pip install playwright==${versions[0]}.*), or ask the admin to add ${v} to GRID_PLAYWRIGHT_SERVERS.`);
    const header = (k: string) => { const h = req.headers[k]; return Array.isArray(h) ? h[0] : h; };
    const browserName = (url.searchParams.get('browser') || header('x-playwright-browser') || 'chromium').toLowerCase();
    if (!['chromium', 'firefox', 'webkit'].includes(browserName)) return PlaywrightGateway.refuse(socket, 400, `Unknown browser "${browserName}"`);
    const launch = safeLaunchOptions(url.searchParams.get('launch-options') ?? header('x-playwright-launch-options'));
    let hw: Record<string, unknown> = {};
    try { hw = JSON.parse(header('x-healwright-options') ?? '{}'); } catch { /* none */ }
    const q = (k: string) => (typeof hw[k] === 'string' ? hw[k] as string : url.searchParams.get(k) ?? undefined)?.slice(0, 200);

    let client: WebSocket | undefined;
    let upstream: WebSocket | undefined;
    let id = '';
    const closeAll = async () => {
      try { client?.close(1000, 'Session ended'); } catch { /* closed */ }
      try { upstream?.close(); } catch { /* closed */ }
      await new Promise((r) => setTimeout(r, 50));
      try { client?.terminate(); upstream?.terminate(); } catch { /* gone */ }
    };
    const ac = new AbortController();
    socket.once('close', () => ac.abort());
    const attached = await this.d.hub.attach(caller, {
      node: 'playwright', browserName: launch.channel ? String(launch.channel) : browserName, platformName: process.platform, name: q('name'), build: q('build'), project: q('project'),
      requested: { playwright: v, browserName, launchOptions: launch },
    }, closeAll, ac.signal);
    if ('error' in attached) return PlaywrightGateway.refuse(socket, 503, attached.error);
    id = attached.id;

    try {
      const target = await this.d.servers.url(v);
      const proxy = header('x-playwright-proxy');
      upstream = new WebSocket(target, {
        headers: {
          'User-Agent': header('user-agent') ?? '', 'x-playwright-browser': browserName, 'x-playwright-launch-options': JSON.stringify(launch),
          ...(proxy !== undefined ? { 'x-playwright-proxy': proxy } : {}),
        },
        maxPayload: 256 * 1024 * 1024, perMessageDeflate: false,
      });
      await new Promise<void>((resolve, reject) => { upstream!.once('open', () => resolve()); upstream!.once('error', reject); upstream!.once('unexpected-response', (_r, res) => reject(new Error(`Playwright server answered ${res.statusCode}`))); });
    } catch (e) {
      PlaywrightGateway.refuse(socket, 503, `Could not reach the Playwright ${v} server: ${(e as Error).message}`);
      await this.d.hub.end(id, 'error', (e as Error).message);
      return;
    }
    if (ac.signal.aborted) { upstream.close(); await this.d.hub.end(id, 'error', 'The client went away before the session started'); return; }

    client = await new Promise<WebSocket>((resolve) => this.wss.handleUpgrade(req, socket, head, resolve));
    const pending = new Map<number, { at: number; method: string; guid: string; name: string; detail?: string }>();
    const policy = this.d.network ?? { mode: 'default' as const };
    let versionSeen = false;

    client.on('message', async (raw, isBinary) => {
      if (isBinary) { upstream!.send(raw, { binary: true }); return; }
      const text = raw.toString();
      let m: Json | undefined;
      try { m = JSON.parse(text); } catch { m = undefined; }
      if (m && m.method === 'goto' && typeof m.params?.url === 'string') {
        try { await assertRequestAllowed(m.params.url, policy); }
        catch (e) {
          const message = (e as Error).message;
          client!.send(JSON.stringify({ id: m.id, error: { error: { message, name: 'Error', stack: `Error: ${message}` } } }));
          this.d.hub.record(id, { method: 'PW', path: `${m.guid}.goto`, ...describeCall('goto', m.guid ?? '', m.params), status: 400, durationMs: 0, error: `blocked: ${message}` });
          return;
        }
      }
      const expr = typeof m?.params?.expression === 'string' ? m.params.expression.trim() : '';
      if (m && m.method?.startsWith('evaluateExpression') && expr.startsWith('healwright_executor:')) {
        const r = this.d.hub.runExecutor(id, expr.slice('healwright_executor:'.length));
        const value = (r.body as { value?: { message?: string } | null }).value;
        if (r.status === 200) client!.send(JSON.stringify({ id: m.id, result: { value: value === null || value === undefined ? { v: 'undefined' } : { s: JSON.stringify(value) } } }));
        else client!.send(JSON.stringify({ id: m.id, error: { error: { message: value?.message ?? 'healwright_executor failed', name: 'Error', stack: '' } } }));
        return;
      }
      if (m?.id !== undefined && m.method && !QUIET.has(m.method) && !m.metadata?.internal) {
        const { name, detail } = describeCall(m.method, m.guid ?? '', m.params, m.metadata?.apiName ?? m.metadata?.title);
        pending.set(m.id, { at: Date.now(), method: m.method, guid: m.guid ?? '', name, detail });
      }
      this.d.hub.touch(id, pending.size);
      if (upstream!.readyState === upstream!.OPEN) upstream!.send(text);
    });
    upstream.on('message', (raw, isBinary) => {
      if (client!.readyState !== client!.OPEN) return;
      if (isBinary) { client!.send(raw, { binary: true }); return; }
      const text = raw.toString();
      client!.send(text);
      let m: Json;
      try { m = JSON.parse(text) as Json; } catch { return; }
      // The browser's version, from the first Browser object the server creates.
      if (!versionSeen && m.method === '__create__' && (m.params as { type?: string } | undefined)?.type === 'Browser') {
        const init = (m.params as { initializer?: { version?: string } }).initializer;
        if (init?.version) { versionSeen = true; this.d.hub.touch(id, pending.size, { browserVersion: init.version }); }
      }
      if (m.id === undefined) return;
      const call = pending.get(m.id);
      if (!call) return;
      pending.delete(m.id);
      const err = m.error?.error?.message;
      this.d.hub.record(id, { method: 'PW', path: `${call.guid.split('@')[0]}.${call.method}`, name: call.name, detail: call.detail, status: err ? 500 : 200, durationMs: Date.now() - call.at, ...(err ? { error: err.split('\n')[0].slice(0, 300) } : {}) });
      this.d.hub.touch(id, pending.size);
    });
    let ended = false;
    const end = (why: string) => {
      if (ended) return;
      ended = true;
      void closeAll();
      void this.d.hub.end(id, 'done', why);
    };
    client.on('close', () => end('The client disconnected'));
    upstream.on('close', () => end('The Playwright server closed the connection'));
    client.on('error', () => end('Client error'));
    upstream.on('error', () => end('Playwright server error'));
  }

  versions() { return this.d.servers.versions(); }

  close() {
    for (const c of this.wss.clients) c.terminate();
    this.wss.close();
    this.d.servers.close();
  }
}
