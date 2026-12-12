import os from 'node:os';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { assertRequestAllowed, type BrowserNetworkPolicy } from '../net/browserGuard.js';
import { detectCatalog, findFfmpeg, pickBrowser, withVersions, type GridBrowser } from './catalog.js';
import { changesPage, commandDetail, commandName } from './commands.js';
import { displayUrl, LocalNode, NodeError, RelayNode, type NodeSession, type RelayConfig } from './nodes.js';
import { VideoRecorder } from './recorder.js';
import type { GridSessionStore } from './store.js';
import { HEALWRIGHT_CAP, type GridCommand, type GridOptions, type GridSession, type GridSessionStatus, type HealwrightCapability } from './types.js';

/**
 * The hub: takes W3C WebDriver requests from any client, starts sessions on
 * a node (a local browser, or a relay to Appium / another grid), forwards
 * every command, and keeps a log, screenshots and a video of each session.
 *
 * Limits: maxSessions at once on this server, maxSessionsPerUser per person,
 * and each relay's own maxSessions. A new-session request waits in a queue
 * (first come, first served) for up to queueTimeoutMs, then fails with
 * "session not created". Sessions with no command for idleTimeoutMs, or
 * longer than maxDurationMs, are ended.
 */

export interface WdResponse { status: number; body: unknown }
/** A response passed through from the node as raw bytes. */
export interface RawResponse { status: number; contentType: string; body: Buffer }

export const wdError = (status: number, error: string, message: string): WdResponse => ({ status, body: { value: { error, message, stacktrace: '' } } });

export interface HubCaller { userId: string; workspaceId: string }

export interface HubDeps {
  store: GridSessionStore;
  tenant: string;
  options?: GridOptions;
  network?: BrowserNetworkPolicy;
  /** ffmpeg for videos; default found on the machine. null = no video. */
  ffmpeg?: string | null;
  /** Called when a session starts, changes or ends (dashboard live updates). */
  onChange?: (s: GridSession) => void;
  localNode?: LocalNode;
}

interface Live {
  session: GridSession;
  node: NodeSession;
  recorder?: VideoRecorder;
  inflight: number;
  n: number;
  screenshots: 'actions' | 'errors' | 'off';
  lastShotAt: number;
  reservation: string;
  ending?: Promise<void>;
  /** The test said passed/failed: keep it when the session then ends normally. */
  verdict?: { status: 'passed' | 'failed'; reason?: string };
}

interface Waiter { userId: string; relay?: string; grant: (id: string) => void; fail: (e: Error) => void }

const MAX_SHOTS = 300;
const secs = (ms: number) => (ms < 10_000 ? String(Math.round(ms / 100) / 10) : String(Math.round(ms / 1000)));
const SHOT_GAP_MS = 400;
const num = (v: string | undefined) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : undefined);

export function gridOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): GridOptions {
  // Two sessions per CPU core (at least 4): measured reliable in docs/PARALLEL.md.
  const max = num(env.GRID_MAX_SESSIONS) ?? Math.max(4, 2 * os.cpus().length);
  const shots = env.GRID_SCREENSHOTS?.toLowerCase();
  return {
    maxSessions: max,
    maxSessionsPerUser: num(env.GRID_MAX_SESSIONS_PER_USER) ?? max,
    queueTimeoutMs: (num(env.GRID_QUEUE_TIMEOUT) ?? 60) * 1000,
    idleTimeoutMs: (num(env.GRID_IDLE_TIMEOUT) ?? 300) * 1000,
    maxDurationMs: (num(env.GRID_MAX_DURATION) ?? 1800) * 1000,
    screenshots: shots === 'errors' || shots === 'off' ? shots : 'actions',
    video: env.GRID_VIDEO !== 'off' && env.GRID_VIDEO !== 'false',
  };
}

/** Merges alwaysMatch with each firstMatch entry (W3C "process capabilities"); legacy desiredCapabilities as a last resort. */
export function capabilityCandidates(body: unknown): Record<string, unknown>[] {
  const b = (body && typeof body === 'object' ? body : {}) as { capabilities?: { alwaysMatch?: Record<string, unknown>; firstMatch?: Record<string, unknown>[] }; desiredCapabilities?: Record<string, unknown> };
  const caps = b.capabilities;
  if (caps && typeof caps === 'object') {
    const always = caps.alwaysMatch && typeof caps.alwaysMatch === 'object' ? caps.alwaysMatch : {};
    const first = Array.isArray(caps.firstMatch) && caps.firstMatch.length ? caps.firstMatch : [{}];
    return first.map((f) => ({ ...always, ...(f && typeof f === 'object' ? f : {}) }));
  }
  if (b.desiredCapabilities && typeof b.desiredCapabilities === 'object') return [b.desiredCapabilities];
  return [{}];
}

const MOBILE = new Set(['android', 'ios', 'tvos']);
const PLATFORM: Record<string, string> = { linux: 'linux', win32: 'windows', darwin: 'mac' };
function platformOk(asked: unknown): boolean {
  if (typeof asked !== 'string' || !asked.trim() || /^any$/i.test(asked)) return true;
  const a = asked.toLowerCase();
  const mine = PLATFORM[process.platform] ?? process.platform;
  if (mine === 'windows') return a.startsWith('win') || a === 'windows';
  if (mine === 'mac') return a === 'mac' || a.startsWith('macos') || a === 'darwin' || a.startsWith('os x');
  return a === mine;
}

/** The vendor options a client sent, cleaned. */
export function healwrightOptions(caps: Record<string, unknown>): HealwrightCapability {
  const o = (caps[HEALWRIGHT_CAP] && typeof caps[HEALWRIGHT_CAP] === 'object' ? caps[HEALWRIGHT_CAP] : {}) as Record<string, unknown>;
  const str = (v: unknown, n = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : undefined);
  const shots = str(o.screenshots);
  return {
    name: str(o.name), build: str(o.build), project: str(o.project), workspace: str(o.workspace, 80), relay: str(o.relay, 40),
    ...(typeof o.video === 'boolean' ? { video: o.video } : {}),
    ...(typeof o.headless === 'boolean' ? { headless: o.headless } : {}),
    ...(shots === 'actions' || shots === 'errors' || shots === 'off' ? { screenshots: shots } : {}),
  };
}

/** Capabilities kept in the session record: no credentials, no browser profile blobs. */
export function safeCaps(caps: Record<string, unknown>): Record<string, unknown> {
  const out = JSON.parse(JSON.stringify(caps ?? {})) as Record<string, unknown>;
  const scrub = (o: unknown, depth = 0): void => {
    if (!o || typeof o !== 'object' || depth > 6) return;
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (/pass|secret|token|key|auth|cookie|credential/i.test(k) && typeof v !== 'object') (o as Record<string, unknown>)[k] = '••••';
      else if (k === 'extensions' && Array.isArray(v)) (o as Record<string, unknown>)[k] = `${v.length} extension(s)`;
      else if (k === 'profile' && typeof v === 'string' && v.length > 200) (o as Record<string, unknown>)[k] = '(profile)';
      else scrub(v, depth + 1);
    }
  };
  scrub(out);
  return out;
}

/**
 * Pages a grid browser on this server may open with "navigate to": web pages,
 * about:blank and data: URLs. Never file: (it would read the server's own
 * files), chrome:, view-source: and friends.
 */
export function isGridNavigable(raw: string): boolean {
  const t = raw.trim();
  if (/^about:blank$/i.test(t) || /^data:/i.test(t)) return true;
  try { const u = new URL(t); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; }
}

/**
 * Driver-specific commands that talk to the browser below WebDriver: Chrome
 * DevTools commands (/goog/cdp/execute, /chromium/send_command...) can open
 * file: pages, set a download folder anywhere on the server, or change the
 * browser's network, past every check the hub makes. Local sessions refuse
 * them unless GRID_ALLOW_CDP=true (a single-user grid you trust). Relays to
 * other servers are not affected: those machines are theirs to protect.
 */
export function localCommandRefused(method: string, sub: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.GRID_ALLOW_CDP === 'true') return undefined;
  if (/^\/(goog|ms|chromium)\/(cdp|send_command)|^\/chromium\/send_command|^\/(goog|ms)\/cast\//i.test(sub)) {
    return `${method} ${sub} (Chrome DevTools commands) is turned off on this grid: it reaches past the grid's safety checks. An administrator can allow it with GRID_ALLOW_CDP=true.`;
  }
  return undefined;
}

type Route = { kind: 'local'; browser: GridBrowser } | { kind: 'relay'; relay: RelayNode };

export class GridHub {
  readonly options: Required<Omit<GridOptions, 'browsers' | 'relays'>>;
  readonly relays: RelayNode[];
  private catalog?: GridBrowser[];
  private readonly givenBrowsers?: GridBrowser[];
  private live = new Map<string, Live>();
  private reservations = new Map<string, { userId: string; relay?: string }>();
  private queue: Waiter[] = [];
  private sweeper: NodeJS.Timeout;
  private readonly ffmpeg?: string;
  private readonly local: LocalNode;
  /** Playwright versions clients can connect with at /playwright (set by the server when the gateway is on). */
  playwrightVersions?: () => string[];

  constructor(private deps: HubDeps) {
    const o = { ...gridOptionsFromEnv({}), ...(deps.options ?? {}) };
    this.options = {
      maxSessions: o.maxSessions ?? 4, maxSessionsPerUser: o.maxSessionsPerUser ?? o.maxSessions ?? 4, queueTimeoutMs: o.queueTimeoutMs ?? 60_000,
      idleTimeoutMs: o.idleTimeoutMs ?? 300_000, maxDurationMs: o.maxDurationMs ?? 1_800_000, screenshots: o.screenshots ?? 'actions', video: o.video ?? true,
    };
    this.givenBrowsers = deps.options?.browsers;
    this.relays = (deps.options?.relays ?? []).map((r: RelayConfig) => new RelayNode(r));
    this.ffmpeg = deps.ffmpeg === null ? undefined : deps.ffmpeg ?? findFfmpeg();
    this.local = deps.localNode ?? new LocalNode();
    this.sweeper = setInterval(() => this.sweep(), 2000);
    this.sweeper.unref();
  }

  /** Browsers this server offers, with versions (asked once). */
  browsers(): GridBrowser[] {
    this.catalog ??= withVersions(this.givenBrowsers ?? detectCatalog());
    return this.catalog;
  }

  status() {
    const browsers = this.browsers();
    return {
      ready: (browsers.length > 0 || this.relays.length > 0) && this.reservations.size < this.options.maxSessions,
      running: this.live.size,
      starting: this.reservations.size - this.live.size,
      queued: this.queue.length,
      maxSessions: this.options.maxSessions,
      maxSessionsPerUser: this.options.maxSessionsPerUser,
      queueTimeoutMs: this.options.queueTimeoutMs,
      idleTimeoutMs: this.options.idleTimeoutMs,
      maxDurationMs: this.options.maxDurationMs,
      video: this.options.video && !!this.ffmpeg,
      screenshots: this.options.screenshots,
      browsers: browsers.map((b) => ({ browserName: b.browserName, version: b.version, channel: b.channel, label: b.label })),
      playwright: this.playwrightVersions ? { endpoint: '/playwright', versions: this.playwrightVersions() } : undefined,
      relays: this.relays.map((r) => ({ name: r.name, url: displayUrl(r.config.url), match: r.config.match, maxSessions: r.config.maxSessions, running: [...this.reservations.values()].filter((x) => x.relay === r.name).length })),
    };
  }

  /** The W3C /status answer (Selenium Grid clients and health checks read value.ready). */
  wdStatus(): WdResponse {
    const s = this.status();
    return { status: 200, body: { value: { ...s, message: s.ready ? 'healwright grid is ready' : s.browsers.length || s.relays.length ? 'healwright grid is busy' : 'healwright grid has no browsers (install chromedriver, or set GRID_BROWSERS / GRID_RELAYS)' } } };
  }

  /** A running session (for access checks and forwarding). */
  get(id: string): GridSession | undefined { return this.live.get(id)?.session; }
  isLive(id: string) { return this.live.has(id); }

  private route(caps: Record<string, unknown>, hw: HealwrightCapability): Route | { error: string } {
    if (hw.relay) {
      const r = this.relays.find((x) => x.name === hw.relay);
      return r ? { kind: 'relay', relay: r } : { error: `No relay named "${hw.relay}". Relays: ${this.relays.map((x) => x.name).join(', ') || 'none'}` };
    }
    const r = this.relays.find((x) => x.matches(caps));
    if (r) return { kind: 'relay', relay: r };
    const platform = typeof caps.platformName === 'string' ? caps.platformName.toLowerCase() : '';
    if (MOBILE.has(platform)) return { error: `No Appium relay for ${caps.platformName} on this grid. Set APPIUM_URL, or add one to GRID_RELAYS.` };
    if (!platformOk(caps.platformName)) return { error: `This grid runs browsers on ${PLATFORM[process.platform] ?? process.platform}, not ${caps.platformName}. Leave platformName out, or add a relay for it.` };
    const picked = pickBrowser(this.browsers(), typeof caps.browserName === 'string' && caps.browserName ? caps.browserName : undefined, typeof caps.browserVersion === 'string' ? caps.browserVersion : caps.browserVersion === undefined ? undefined : String(caps.browserVersion));
    if ('error' in picked) return picked;
    return { kind: 'local', browser: picked.browser };
  }

  private fits(userId: string, relay?: string) {
    const all = [...this.reservations.values()];
    if (all.length >= this.options.maxSessions) return false;
    if (all.filter((r) => r.userId === userId).length >= this.options.maxSessionsPerUser) return false;
    const rc = relay ? this.relays.find((r) => r.name === relay)?.config : undefined;
    if (rc?.maxSessions && all.filter((r) => r.relay === relay).length >= rc.maxSessions) return false;
    return true;
  }

  private reserve(userId: string, relay: string | undefined, signal?: AbortSignal): Promise<string> {
    const take = () => { const id = randomUUID(); this.reservations.set(id, { userId, relay }); return id; };
    if (!this.queue.length && this.fits(userId, relay)) return Promise.resolve(take());
    return new Promise((resolve, reject) => {
      const w: Waiter = {
        userId, relay,
        grant: (id) => { cleanup(); resolve(id); },
        fail: (e) => { cleanup(); reject(e); },
      };
      const timer = setTimeout(() => w.fail(new NodeError(500, 'session not created', `No free session within ${secs(this.options.queueTimeoutMs)} s: this grid runs ${this.options.maxSessions} session(s) at once, ${this.options.maxSessionsPerUser} per person. Try again, or raise GRID_MAX_SESSIONS.`)), this.options.queueTimeoutMs);
      const onAbort = () => w.fail(new NodeError(500, 'session not created', 'The client went away while queued'));
      signal?.addEventListener('abort', onAbort);
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); this.queue = this.queue.filter((x) => x !== w); };
      this.queue.push(w);
    });
  }

  private release(reservation: string) {
    this.reservations.delete(reservation);
    this.pump();
  }

  /** Hands free slots to waiting requests, oldest first (a request that does not fit yet does not block others). */
  private pump() {
    for (const w of [...this.queue]) {
      if (!this.fits(w.userId, w.relay)) continue;
      const id = randomUUID();
      this.reservations.set(id, { userId: w.userId, relay: w.relay });
      w.grant(id);
    }
  }

  /** POST /session. */
  async createSession(caller: HubCaller, body: unknown, signal?: AbortSignal): Promise<WdResponse> {
    const candidates = capabilityCandidates(body);
    let route: Route | undefined;
    let caps: Record<string, unknown> = {};
    const errors: string[] = [];
    for (const c of candidates) {
      const r = this.route(c, healwrightOptions(c));
      if ('error' in r) { errors.push(r.error); continue; }
      route = r; caps = c; break;
    }
    if (!route) return wdError(500, 'session not created', [...new Set(errors)].join(' | '));
    const hw = healwrightOptions(caps);
    const now = Date.now();
    const session: GridSession = {
      id: randomUUID().replace(/-/g, ''), tenant: this.deps.tenant, workspaceId: caller.workspaceId, userId: caller.userId,
      name: hw.name, build: hw.build, project: hw.project, status: 'queued',
      node: route.kind === 'local' ? 'local' : route.relay.name,
      browserName: route.kind === 'local' ? route.browser.browserName : typeof caps.browserName === 'string' ? caps.browserName : undefined,
      browserVersion: route.kind === 'local' ? route.browser.version : undefined,
      platformName: typeof caps.platformName === 'string' ? caps.platformName : undefined,
      requested: safeCaps(caps), createdAt: now, commands: 0, errors: 0, screenshots: 0,
    };
    let reservation: string;
    try {
      reservation = await this.reserve(caller.userId, route.kind === 'relay' ? route.relay.name : undefined, signal);
    } catch (e) {
      const err = e as NodeError;
      if (!signal?.aborted) this.finish(session, 'error', err.message);
      return wdError(500, 'session not created', err.message);
    }
    session.status = 'running';
    session.startedAt = Date.now();
    let node: NodeSession;
    try {
      const headless = hw.headless === false && process.platform === 'linux' && !process.env.DISPLAY ? true : hw.headless ?? process.env.GRID_HEADLESS !== 'false';
      if (hw.headless === false && headless) (session.annotations ??= []).push({ at: Date.now(), text: 'A visible window was asked for, but this server has no display: running headless.', level: 'warn' });
      node = route.kind === 'local'
        ? await this.local.start(route.browser, caps, { headless, browserArgs: this.browserArgs() })
        : await route.relay.start(caps, { headless });
    } catch (e) {
      this.release(reservation);
      const err = e instanceof NodeError ? e : new NodeError(500, 'session not created', (e as Error).message);
      this.finish(session, 'error', err.message);
      return wdError(err.status >= 400 && err.status < 600 ? err.status : 500, err.error, err.message);
    }
    if (signal?.aborted) {
      await node.stop();
      this.release(reservation);
      this.finish(session, 'error', 'The client went away before the session started');
      return wdError(500, 'session not created', 'client went away');
    }
    const nodeCaps = node.capabilities;
    if (typeof nodeCaps.browserVersion === 'string') session.browserVersion = nodeCaps.browserVersion;
    // Learn versions the binary would not tell (Windows), so later sessions can ask for them.
    if (route.kind === 'local' && !route.browser.version && typeof nodeCaps.browserVersion === 'string') route.browser.version = nodeCaps.browserVersion;
    if (typeof nodeCaps.browserName === 'string' && route.kind === 'relay') session.browserName = nodeCaps.browserName;
    if (typeof nodeCaps.platformName === 'string') session.platformName = nodeCaps.platformName;
    const live: Live = { session, node, inflight: 0, n: 0, screenshots: hw.screenshots ?? this.options.screenshots, lastShotAt: 0, reservation };
    this.live.set(session.id, live);
    session.lastCommandAt = Date.now();
    if ((hw.video ?? this.options.video) && this.ffmpeg && node.debuggerAddress) {
      const rec = new VideoRecorder({ ffmpeg: this.ffmpeg, debuggerAddress: node.debuggerAddress, outFile: path.join(this.deps.store.sessionDir(session.tenant, session.id), 'video.webm') });
      try { await rec.start(); live.recorder = rec; } catch (e) { (session.annotations ??= []).push({ at: Date.now(), text: `No video: ${(e as Error).message}`, level: 'warn' }); }
    }
    this.deps.store.save(session);
    this.deps.onChange?.(session);
    return { status: 200, body: { value: { sessionId: session.id, capabilities: this.clientCaps(nodeCaps, session) } } };
  }

  /**
   * A session the hub does not forward itself (a Playwright connection): it
   * takes a slot like any other (queue, limits), shows in the dashboard, and
   * ends through `stop` on idle, time-out, a stop from the dashboard or
   * shutdown. The caller logs its commands with record() and reports activity with touch().
   */
  async attach(caller: HubCaller, meta: Pick<GridSession, 'node' | 'browserName' | 'browserVersion' | 'platformName' | 'name' | 'build' | 'project' | 'requested'>, stop: () => Promise<void>, signal?: AbortSignal): Promise<{ id: string } | { error: string }> {
    const session: GridSession = {
      id: randomUUID().replace(/-/g, ''), tenant: this.deps.tenant, workspaceId: caller.workspaceId, userId: caller.userId,
      ...meta, requested: safeCaps(meta.requested), status: 'queued', createdAt: Date.now(), commands: 0, errors: 0, screenshots: 0,
    };
    let reservation: string;
    try { reservation = await this.reserve(caller.userId, undefined, signal); } catch (e) {
      if (!signal?.aborted) this.finish(session, 'error', (e as Error).message);
      return { error: (e as Error).message };
    }
    session.status = 'running';
    session.startedAt = session.lastCommandAt = Date.now();
    this.live.set(session.id, { session, node: { remoteId: '', sessionUrl: '', capabilities: {}, stop }, inflight: 0, n: 0, screenshots: 'off', lastShotAt: 0, reservation });
    this.deps.store.save(session);
    this.deps.onChange?.(session);
    return { id: session.id };
  }

  /** healwright_executor for attached sessions (Playwright: page.evaluate('healwright_executor: {...}')). */
  runExecutor(id: string, json: string): WdResponse {
    const live = this.live.get(id);
    return live ? this.executor(live, json) : wdError(404, 'invalid session id', 'The session has ended');
  }

  /** Logs a command of an attached session. */
  record(id: string, c: Omit<GridCommand, 'n' | 'at' | 'name' | 'detail'> & { name: string; detail?: string }) {
    const live = this.live.get(id);
    if (!live) return;
    const cmd: GridCommand = { n: live.n++, at: Date.now() - c.durationMs, ...c };
    if (!cmd.detail) delete cmd.detail;
    live.session.commands++;
    if (c.error) live.session.errors++;
    try { this.deps.store.appendCommand(live.session.tenant, live.session.id, cmd); } catch { /* disk full */ }
  }

  /** Activity on an attached session: keeps it from idling out while commands are pending. */
  touch(id: string, inflight: number, patch?: Partial<Pick<GridSession, 'browserVersion' | 'reason'>> & { verdict?: { status: 'passed' | 'failed'; reason?: string } }) {
    const live = this.live.get(id);
    if (!live) return;
    live.inflight = inflight;
    live.session.lastCommandAt = Date.now();
    if (patch?.browserVersion) live.session.browserVersion = patch.browserVersion;
    if (patch?.verdict) { live.verdict = patch.verdict; live.session.reason = patch.verdict.reason; }
  }

  /** What the client sees: the node's capabilities without its internal addresses. */
  private clientCaps(caps: Record<string, unknown>, s: GridSession) {
    const out = JSON.parse(JSON.stringify(caps)) as Record<string, unknown>;
    for (const k of ['goog:chromeOptions', 'ms:edgeOptions']) {
      const o = out[k] as Record<string, unknown> | undefined;
      if (o && typeof o === 'object') delete o.debuggerAddress;
    }
    delete out['se:cdp'];
    delete out.webSocketUrl;
    out[HEALWRIGHT_CAP] = { sessionId: s.id, node: s.node, ...(s.name ? { name: s.name } : {}), ...(s.build ? { build: s.build } : {}) };
    return out;
  }

  private browserArgs(): string[] {
    // Cloud metadata names never resolve in grid browsers (see BrowserNetworkPolicy); navigations are checked as well.
    const names = ['metadata.google.internal', 'metadata.goog', 'metadata', 'instance-data', 'instance-data.ec2.internal'];
    return [`--host-resolver-rules=${names.map((n) => `MAP ${n} ~NOTFOUND`).join(', ')}`];
  }

  /** Any command on a session: /session/<id><sub>. */
  async command(id: string, method: string, sub: string, raw: Buffer | undefined, query = ''): Promise<WdResponse | RawResponse> {
    const live = this.live.get(id);
    if (!live) {
      const old = this.deps.store.get(this.deps.tenant, id);
      return wdError(404, 'invalid session id', old ? `Session ${id} has ended (${old.status}${old.reason ? `: ${old.reason}` : ''})` : `No session ${id}`);
    }
    const s = live.session;
    let body: unknown;
    if (raw?.length) { try { body = JSON.parse(raw.toString('utf8')); } catch { return wdError(400, 'invalid argument', 'The request body is not JSON'); } }
    if (method === 'DELETE' && sub === '') {
      this.log(live, { method, path: sub, status: 200, durationMs: 0 }, body);
      await this.end(id, 'done');
      return { status: 200, body: { value: null } };
    }
    if (method === 'POST' && sub === '/execute/sync') {
      const script = String((body as { script?: unknown } | undefined)?.script ?? '');
      if (script.startsWith('healwright_executor:')) return this.executor(live, script.slice('healwright_executor:'.length));
    }
    if (s.node === 'local') {
      const why = localCommandRefused(method, sub);
      if (why) {
        this.log(live, { method, path: sub, status: 400, durationMs: 0, error: `unsupported operation: ${why}` }, body);
        return wdError(400, 'unsupported operation', why);
      }
    }
    if (method === 'POST' && sub === '/url' && s.node === 'local') {
      try {
        const url = String((body as { url?: unknown } | undefined)?.url ?? '');
        if (!isGridNavigable(url)) throw new Error(`Navigation to a "${url.split(':', 1)[0]}:" URL is blocked; only http(s), about:blank and data: pages can be opened on this grid.`);
        await assertRequestAllowed(url, this.deps.network ?? { mode: 'default' });
      }
      catch (e) {
        const r = wdError(400, 'invalid argument', (e as Error).message);
        this.log(live, { method, path: sub, status: 400, durationMs: 0, error: `invalid argument: ${(e as Error).message}` }, body);
        return r;
      }
    }
    live.inflight++;
    s.lastCommandAt = Date.now();
    const started = Date.now();
    let res: RawResponse;
    try {
      const r = await fetch(live.node.sessionUrl + sub + query, {
        method,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...(live.node.authHeader ? { Authorization: live.node.authHeader } : {}) },
        body: method === 'GET' || method === 'DELETE' ? undefined : raw?.length ? new Uint8Array(raw) : method === 'POST' ? '{}' : undefined,
        signal: AbortSignal.timeout(Math.max(this.options.idleTimeoutMs, 600_000)),
      });
      res = { status: r.status, contentType: r.headers.get('content-type') ?? 'application/json; charset=utf-8', body: Buffer.from(await r.arrayBuffer()) };
    } catch (e) {
      live.inflight--;
      const msg = `The browser did not answer: ${(e as Error).name === 'TimeoutError' ? 'timed out' : (e as Error).message}`;
      this.log(live, { method, path: sub, status: 500, durationMs: Date.now() - started, error: `unknown error: ${msg}` }, body);
      return wdError(500, 'unknown error', msg);
    }
    live.inflight--;
    s.lastCommandAt = Date.now();
    let error: string | undefined;
    if (res.status >= 400) {
      try {
        const v = JSON.parse(res.body.toString('utf8')).value;
        const code = String(v?.error ?? `HTTP ${res.status}`);
        const msg = String(v?.message ?? '').split('\n')[0].replace(new RegExp(`^${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*`), '').slice(0, 300);
        error = msg ? `${code}: ${msg}` : code;
      } catch { error = `HTTP ${res.status}`; }
    }
    const cmd = this.log(live, { method, path: sub, status: res.status, durationMs: Date.now() - started, error }, body);
    if (res.status < 400 && live.recorder && method === 'POST' && sub === '/window') await live.recorder.follow(String((body as { handle?: unknown } | undefined)?.handle ?? ''));
    if (res.status < 400 && live.recorder && method === 'DELETE' && sub === '/window') await live.recorder.follow();
    await this.maybeScreenshot(live, cmd);
    return res;
  }

  private expectedMiss(method: string, sub: string, error?: string) {
    // Waits poll "find element" until it appears: misses there are not failures of the test.
    return !!error && /^no such (element|shadow root)/.test(error) && method === 'POST' && /\/elements?$/.test(sub);
  }

  private log(live: Live, c: Omit<GridCommand, 'n' | 'at' | 'name' | 'detail'>, body: unknown): GridCommand {
    const cmd: GridCommand = { n: live.n++, at: Date.now() - c.durationMs, name: commandName(c.method, c.path), ...c };
    const detail = commandDetail(c.method, c.path, body);
    if (detail) cmd.detail = detail;
    live.session.commands++;
    if (c.error && !this.expectedMiss(c.method, c.path, c.error)) live.session.errors++;
    try { this.deps.store.appendCommand(live.session.tenant, live.session.id, cmd); } catch { /* disk full: the session goes on */ }
    return cmd;
  }

  private async maybeScreenshot(live: Live, cmd: GridCommand) {
    if (live.screenshots === 'off' || live.session.screenshots >= MAX_SHOTS) return;
    const failed = !!cmd.error && !this.expectedMiss(cmd.method, cmd.path, cmd.error);
    const want = failed || (live.screenshots === 'actions' && !cmd.error && changesPage(cmd.method, cmd.path));
    if (!want) return;
    // Scripts and pointer actions can come in bursts: at most one picture per SHOT_GAP_MS for those.
    if (!failed && /^\/(execute|actions)/.test(cmd.path) && Date.now() - live.lastShotAt < SHOT_GAP_MS) return;
    try {
      const r = await fetch(`${live.node.sessionUrl}/screenshot`, { headers: live.node.authHeader ? { Authorization: live.node.authHeader } : {}, signal: AbortSignal.timeout(10_000) });
      if (!r.ok) return;
      const v = (await r.json() as { value?: unknown }).value;
      if (typeof v !== 'string') return;
      const name = `shot-${cmd.n}.png`;
      this.deps.store.saveFile(live.session.tenant, live.session.id, name, Buffer.from(v, 'base64'));
      live.session.screenshots++;
      live.lastShotAt = Date.now();
      // The log line was written already: add a small record that links the picture to it.
      this.deps.store.appendCommand(live.session.tenant, live.session.id, { ...cmd, screenshot: name });
    } catch { /* an alert is open, or the window closed */ }
  }

  /**
   * driver.executeScript('healwright_executor: {"action": "...", "arguments": {...}}')
   *
   *   setSessionStatus  { status: "passed" | "failed", reason? }
   *   setSessionName    { name }
   *   setBuild          { build }
   *   annotate          { data | text, level?: "info" | "warn" | "error" }
   *   getSessionDetails {}  -> the session record
   */
  private executor(live: Live, json: string): WdResponse {
    let cmd: { action?: string; arguments?: Record<string, unknown> };
    try { cmd = JSON.parse(json.trim()); } catch { return wdError(400, 'invalid argument', 'healwright_executor: expects JSON, e.g. healwright_executor: {"action":"setSessionStatus","arguments":{"status":"passed"}}'); }
    const a = cmd.arguments ?? {};
    const s = live.session;
    const str = (v: unknown, n: number) => String(v ?? '').trim().slice(0, n);
    switch (cmd.action) {
      case 'setSessionStatus': {
        const st = str(a.status, 10).toLowerCase();
        if (st !== 'passed' && st !== 'failed') return wdError(400, 'invalid argument', 'status must be "passed" or "failed"');
        live.verdict = { status: st, reason: str(a.reason, 500) || undefined };
        s.reason = live.verdict.reason;
        break;
      }
      case 'setSessionName': s.name = str(a.name, 200) || s.name; break;
      case 'setBuild': s.build = str(a.build, 200) || s.build; break;
      case 'annotate': {
        const level = a.level === 'warn' || a.level === 'error' ? a.level : 'info';
        const list = (s.annotations ??= []);
        if (list.length < 200) list.push({ at: Date.now(), text: str(a.data ?? a.text, 1000), level });
        break;
      }
      case 'getSessionDetails': return { status: 200, body: { value: { ...s } } };
      default: return wdError(400, 'invalid argument', `Unknown healwright_executor action "${str(cmd.action, 40)}". Use setSessionStatus, setSessionName, setBuild, annotate or getSessionDetails.`);
    }
    s.lastCommandAt = Date.now();
    this.deps.store.save(s);
    this.deps.onChange?.(s);
    return { status: 200, body: { value: null } };
  }

  /** Ends a running session: stops the video, closes the browser, frees the slot. */
  async end(id: string, why: GridSessionStatus, reason?: string): Promise<void> {
    const live = this.live.get(id);
    if (!live) return;
    if (live.ending) return live.ending;
    live.ending = (async () => {
      const s = live.session;
      const video = live.recorder ? await live.recorder.stop().catch(() => false) : false;
      await live.node.stop();
      this.live.delete(id);
      this.release(live.reservation);
      if (video) s.video = 'video.webm';
      const status: GridSessionStatus = why === 'done' && live.verdict ? live.verdict.status : why;
      this.finish(s, status, why === 'done' ? live.verdict?.reason ?? s.reason : reason ?? s.reason);
    })();
    return live.ending;
  }

  private finish(s: GridSession, status: GridSessionStatus, reason?: string) {
    s.status = status;
    if (reason) s.reason = reason;
    s.endedAt = Date.now();
    this.deps.store.save(s);
    this.deps.onChange?.(s);
  }

  private sweep() {
    const now = Date.now();
    for (const [id, l] of this.live) {
      if (l.ending) continue;
      const s = l.session;
      if (now - (s.startedAt ?? s.createdAt) > this.options.maxDurationMs) void this.end(id, 'timeout', `Ended after the ${Math.round(this.options.maxDurationMs / 60000)} min session limit`);
      else if (l.inflight === 0 && now - (s.lastCommandAt ?? s.createdAt) > this.options.idleTimeoutMs) void this.end(id, 'timeout', `No command for ${secs(this.options.idleTimeoutMs)} s`);
    }
  }

  /** Ends every session (server shutdown). */
  async close() {
    clearInterval(this.sweeper);
    for (const w of [...this.queue]) w.fail(new NodeError(500, 'session not created', 'The server is shutting down'));
    await Promise.all([...this.live.keys()].map((id) => this.end(id, 'stopped', 'The server shut down')));
    await this.deps.store.drain?.();
  }
}
