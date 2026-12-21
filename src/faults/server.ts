import http from 'node:http';
import { randomBytes } from 'node:crypto';
import {
  FAULT_KINDS, FAULT_LIMITS, FaultConfigError,
  type FaultCall, type FaultConfig, type FaultEndpoint, type FaultKind, type FaultRule, type FaultTool,
} from './types.js';

/**
 * The fault server (see types.ts). One HTTP server with three parts:
 *
 *   POST /mcp                 MCP over streamable HTTP (JSON answers): initialize, tools/list, tools/call, ping
 *   ANY  /http/<endpoint>     plain JSON endpoints for Power Automate HTTP actions and custom connectors
 *   /_faults/<key>/…          control API: see and change the faults, read the call log
 *
 * The control key is random unless given, so only whoever started the server
 * (and the tests it hands the control URL to) can change faults.
 */

export const DEFAULT_FAULT_CONFIG: FaultConfig = {
  tools: [
    {
      name: 'lookup_order', description: 'Look up an order by id and return its status and delivery date.',
      inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
      result: { orderId: '{{orderId}}', status: 'shipped', eta: '2026-12-24' },
    },
    {
      name: 'create_ticket', description: 'Open a support ticket and return its number.',
      inputSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
      result: { ticketId: 'T-1001', summary: '{{summary}}', status: 'open' },
    },
  ],
  endpoints: [
    { name: 'submit-leave', response: { requestId: 'LR-2041', status: 'submitted', days: '{{days}}' } },
    { name: 'leave-balance', response: { employeeId: '{{employeeId}}', remainingDays: 12 } },
  ],
  rules: [],
};

const MCP_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const HTTP_STATUS: Partial<Record<FaultKind, number>> = { http500: 500, http502: 502, http503: 503, http429: 429, http401: 401, http403: 403, http404: 404 };

// ---------- validation ----------

const NAME = /^[\w./-]{1,64}$/;
const fail = (m: string): never => { throw new FaultConfigError(m); };

export function parseRule(raw: unknown, i = 0): FaultRule {
  if (!raw || typeof raw !== 'object') return fail(`rules[${i}] must be an object`);
  const o = raw as Record<string, unknown>;
  const target = typeof o.target === 'string' ? o.target.trim() : '';
  if (target !== '*' && !NAME.test(target)) fail(`rules[${i}].target must be a tool or endpoint name, or "*"`);
  if (!FAULT_KINDS.includes(o.fault as FaultKind)) fail(`rules[${i}].fault must be one of: ${FAULT_KINDS.join(', ')}`);
  const int = (k: string, min: number, max: number) => {
    const v = o[k];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) return fail(`rules[${i}].${k} must be a whole number from ${min} to ${max}`);
    return v;
  };
  const r: FaultRule = { target, fault: o.fault as FaultKind };
  if (typeof o.id === 'string' && /^[\w-]{1,40}$/.test(o.id)) r.id = o.id;
  if (o.message !== undefined) { if (typeof o.message !== 'string') fail(`rules[${i}].message must be text`); r.message = (o.message as string).slice(0, 2000); }
  const delay = int('delayMs', 0, FAULT_LIMITS.delayMs); if (delay !== undefined) r.delayMs = delay;
  const after = int('after', 0, 1_000_000); if (after !== undefined) r.after = after;
  const times = int('times', 1, 1_000_000); if (times !== undefined) r.times = times;
  if (o.calls !== undefined) {
    if (!Array.isArray(o.calls) || !o.calls.length || o.calls.length > 100 || o.calls.some((n) => !Number.isInteger(n) || (n as number) < 1)) fail(`rules[${i}].calls must be a list of call numbers (1 = first call)`);
    r.calls = [...(o.calls as number[])];
  }
  return r;
}

export function parseRules(raw: unknown): FaultRule[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray((raw as { rules?: unknown }).rules) ? (raw as { rules: unknown[] }).rules : fail('Send {"rules": [...]}');
  if (list.length > FAULT_LIMITS.rules) fail(`At most ${FAULT_LIMITS.rules} rules`);
  return list.map(parseRule);
}

export function parseFaultConfig(raw: unknown): FaultConfig {
  if (!raw || typeof raw !== 'object') return fail('The fault config must be a JSON object');
  const o = raw as Record<string, unknown>;
  const tools = o.tools === undefined ? DEFAULT_FAULT_CONFIG.tools : Array.isArray(o.tools) ? o.tools.map((t, i): FaultTool => {
    const x = (t ?? {}) as Record<string, unknown>;
    if (typeof x.name !== 'string' || !NAME.test(x.name)) fail(`tools[${i}].name must be 1-64 letters, digits, _ . / -`);
    if (x.inputSchema !== undefined && (typeof x.inputSchema !== 'object' || !x.inputSchema)) fail(`tools[${i}].inputSchema must be a JSON schema object`);
    return { name: x.name as string, description: typeof x.description === 'string' ? x.description : undefined, inputSchema: x.inputSchema as Record<string, unknown> | undefined, result: x.result ?? 'ok' };
  }) : fail('tools must be a list');
  const endpoints = o.endpoints === undefined ? DEFAULT_FAULT_CONFIG.endpoints : Array.isArray(o.endpoints) ? o.endpoints.map((e, i): FaultEndpoint => {
    const x = (e ?? {}) as Record<string, unknown>;
    if (typeof x.name !== 'string' || !NAME.test(x.name)) fail(`endpoints[${i}].name must be 1-64 letters, digits, _ . / -`);
    if (x.status !== undefined && (!Number.isInteger(x.status) || (x.status as number) < 200 || (x.status as number) > 599)) fail(`endpoints[${i}].status must be an HTTP status`);
    return { name: x.name as string, status: x.status as number | undefined, response: x.response ?? {} };
  }) : fail('endpoints must be a list');
  if (tools.length > FAULT_LIMITS.tools || endpoints.length > FAULT_LIMITS.endpoints) fail('Too many tools or endpoints');
  for (const list of [tools, endpoints]) {
    const seen = new Set<string>();
    for (const x of list) { if (seen.has(x.name)) fail(`"${x.name}" is listed twice`); seen.add(x.name); }
  }
  return { tools, endpoints, rules: o.rules === undefined ? [] : parseRules(o.rules) };
}

/** Replaces "{{name}}" in strings with the call's arguments. */
export function fillArgs(value: unknown, args: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    const whole = /^\{\{\s*([\w.-]+)\s*\}\}$/.exec(value);
    if (whole) return args[whole[1]] ?? null;
    return value.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, k: string) => (args[k] === undefined ? '' : typeof args[k] === 'string' ? (args[k] as string) : JSON.stringify(args[k])));
  }
  if (Array.isArray(value)) return value.map((v) => fillArgs(v, args));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillArgs(v, args)]));
  return value;
}

// ---------- server ----------

interface LiveRule extends FaultRule { id: string; seen: number; hits: number }

export interface FaultServerOptions {
  port?: number;
  host?: string;
  config?: FaultConfig;
  /** Control key in the control URL; random when missing. */
  controlKey?: string;
  log?: (line: string) => void;
}

export class FaultServer {
  readonly controlKey: string;
  private server = http.createServer((req, res) => { void this.handle(req, res); });
  private rules: LiveRule[] = [];
  private calls: FaultCall[] = [];
  private counts = new Map<string, number>();
  private sessions = new Set<string>();
  private config: FaultConfig;
  private nextRule = 1;
  private hanging = new Set<http.ServerResponse>();
  port = 0;

  constructor(private o: FaultServerOptions = {}) {
    this.config = o.config ?? DEFAULT_FAULT_CONFIG;
    this.controlKey = o.controlKey ?? randomBytes(16).toString('hex');
    if (!/^[\w-]{8,128}$/.test(this.controlKey)) throw new FaultConfigError('The control key must be 8-128 letters, digits, _ or -');
    this.setRules(this.config.rules);
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.o.port ?? 0, this.o.host ?? '127.0.0.1', () => resolve());
    });
    this.port = (this.server.address() as { port: number }).port;
    return this;
  }

  get url() { return `http://${this.o.host && this.o.host !== '0.0.0.0' && this.o.host !== '::' ? this.o.host : '127.0.0.1'}:${this.port}`; }
  get controlUrl() { return `${this.url}/_faults/${this.controlKey}`; }

  async close() {
    for (const r of this.hanging) r.destroy();
    this.server.closeAllConnections?.();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** Replaces all rules (and restarts call counting). */
  setRules(rules: FaultRule[]) {
    this.rules = [];
    this.counts.clear();
    this.addRules(rules);
  }

  addRules(rules: FaultRule[]) {
    if (this.rules.length + rules.length > FAULT_LIMITS.rules) throw new FaultConfigError(`At most ${FAULT_LIMITS.rules} rules`);
    for (const r of rules) {
      const id = r.id && !this.rules.some((x) => x.id === r.id) ? r.id : `r${this.nextRule++}`;
      this.rules.push({ ...r, id, seen: 0, hits: 0 });
    }
  }

  reset() { this.setRules([]); this.calls = []; }

  state() {
    return {
      rules: this.rules.map(({ seen, ...r }) => ({ ...r, calls: seen })),
      calls: this.calls,
      tools: this.config.tools.map((t) => t.name),
      endpoints: this.config.endpoints.map((e) => e.name),
    };
  }

  /** Decides what this call gets, and logs it. */
  private decide(via: FaultCall['via'], target: string, args: unknown): { fault: FaultKind; rule?: LiveRule } {
    const n = (this.counts.get(target) ?? 0) + 1;
    this.counts.set(target, n);
    let chosen: LiveRule | undefined;
    for (const r of this.rules) {
      if (r.target !== '*' && r.target !== target) continue;
      r.seen++;
      if (chosen) continue;
      if (r.calls && !r.calls.includes(r.seen)) continue;
      if (r.after !== undefined && r.seen <= r.after) continue;
      if (r.times !== undefined && r.hits >= r.times) continue;
      chosen = r;
    }
    if (chosen) chosen.hits++;
    const fault = chosen?.fault ?? 'ok';
    this.calls.push({ at: Date.now(), via, target, n, fault, ruleId: chosen?.id, args });
    if (this.calls.length > FAULT_LIMITS.log) this.calls.splice(0, this.calls.length - FAULT_LIMITS.log);
    this.o.log?.(`${via} ${target} #${n}: ${fault}${chosen ? ` (rule ${chosen.id})` : ''}`);
    return { fault, rule: chosen };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] === '_faults') return await this.control(req, res, parts.slice(1));
      if (url.pathname === '/mcp') return await this.mcp(req, res);
      if (parts[0] === 'http' && parts.length >= 2) return await this.endpoint(req, res, decodeURIComponent(parts.slice(1).join('/')), url);
      if (url.pathname === '/' || url.pathname === '/health') return json(res, 200, { ok: true, mcp: '/mcp', http: this.config.endpoints.map((e) => `/http/${e.name}`) });
      json(res, 404, { error: 'Not found' });
    } catch (e) {
      if (!res.headersSent) json(res, e instanceof FaultConfigError ? 400 : 500, { error: (e as Error).message });
      else res.destroy();
    }
  }

  private async control(req: http.IncomingMessage, res: http.ServerResponse, parts: string[]) {
    // Unknown keys get the same answer as unknown paths.
    if (parts[0] !== this.controlKey) return json(res, 404, { error: 'Not found' });
    const [, what, id] = parts;
    const m = req.method ?? 'GET';
    if (!what && m === 'GET') return json(res, 200, this.state());
    if (what === 'reset' && m === 'POST') { this.reset(); return json(res, 200, this.state()); }
    // PUT rules (or POST set) replaces every rule; POST rules adds.
    if ((what === 'rules' && !id && (m === 'PUT' || m === 'POST')) || (what === 'set' && m === 'POST')) {
      const rules = parseRules(await readJson(req));
      if (m === 'PUT' || what === 'set') this.setRules(rules); else this.addRules(rules);
      return json(res, 200, this.state());
    }
    if (what === 'rules' && id && m === 'DELETE') {
      const before = this.rules.length;
      this.rules = this.rules.filter((r) => r.id !== id);
      return json(res, before === this.rules.length ? 404 : 200, this.state());
    }
    json(res, 405, { error: 'Use GET, POST reset, PUT/POST rules or DELETE rules/<id>' });
  }

  // ----- MCP (streamable HTTP, JSON answers) -----

  private async mcp(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.method === 'DELETE') { const s = req.headers['mcp-session-id']; if (typeof s === 'string') this.sessions.delete(s); res.writeHead(200).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST, DELETE' }).end(); return; }
    let body: unknown;
    try { body = await readJson(req); } catch { return json(res, 400, rpcError(null, -32700, 'Parse error')); }
    const batch = Array.isArray(body);
    const msgs = (batch ? body : [body]) as Array<{ jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }>;
    if (!msgs.length) return json(res, 400, rpcError(null, -32600, 'Invalid Request'));
    const requests = msgs.filter((m) => m && m.id !== undefined && typeof m.method === 'string');
    if (!requests.length) { res.writeHead(202).end(); return; } // notifications only (e.g. notifications/initialized)

    const out: unknown[] = [];
    const headers: Record<string, string> = {};
    for (const m of requests) {
      if (m.method === 'initialize') {
        const asked = String(m.params?.protocolVersion ?? '');
        const sid = randomBytes(12).toString('hex');
        this.sessions.add(sid);
        headers['mcp-session-id'] = sid;
        out.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: MCP_VERSIONS.includes(asked) ? asked : MCP_VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'healwright-fault-server', version: '1.0.0' }, instructions: 'Test tools that fail on purpose (healwright fault server).' } });
      } else if (m.method === 'ping') out.push({ jsonrpc: '2.0', id: m.id, result: {} });
      else if (m.method === 'tools/list') {
        // "tools/list" can be a fault target too: break tool discovery.
        const d = this.rules.some((r) => r.target === 'tools/list') ? this.decide('mcp', 'tools/list', undefined) : { fault: 'ok' as FaultKind };
        if (d.fault === 'slow') await sleep(d.rule?.delayMs ?? 5000);
        else if (d.fault !== 'ok') return this.mcpFault(res, m.id ?? null, d.fault, d.rule);
        out.push({ jsonrpc: '2.0', id: m.id, result: { tools: this.config.tools.map((t) => ({ name: t.name, description: t.description ?? t.name, inputSchema: t.inputSchema ?? { type: 'object', properties: {} } })) } });
      } else if (m.method === 'tools/call') {
        const name = String(m.params?.name ?? '');
        const args = (m.params?.arguments && typeof m.params.arguments === 'object' ? m.params.arguments : {}) as Record<string, unknown>;
        const tool = this.config.tools.find((t) => t.name === name);
        if (!tool) { out.push(rpcError(m.id ?? null, -32602, `Unknown tool: ${name}`)); continue; }
        const d = this.decide('mcp', name, args);
        if (d.fault === 'slow') await sleep(d.rule?.delayMs ?? 5000);
        else if (d.fault !== 'ok') {
          if (requests.length > 1) { out.push(rpcError(m.id ?? null, -32603, d.rule?.message ?? `Injected fault: ${d.fault}`)); continue; }
          return this.mcpFault(res, m.id ?? null, d.fault, d.rule, tool);
        }
        const value = fillArgs(tool.result, args);
        out.push({ jsonrpc: '2.0', id: m.id, result: typeof value === 'string' ? { content: [{ type: 'text', text: value }], isError: false } : { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false } });
      } else out.push(rpcError(m.id ?? null, -32601, `Method not found: ${m.method}`));
    }
    json(res, 200, batch ? out : out[0], headers);
  }

  private async mcpFault(res: http.ServerResponse, id: string | number | null, fault: FaultKind, rule?: LiveRule, tool?: FaultTool) {
    const message = rule?.message ?? (tool ? `${tool.name} failed: the service is unavailable` : 'Injected fault');
    switch (fault) {
      case 'isError': return json(res, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: message }], isError: true } });
      case 'rpcError': return json(res, 200, rpcError(id, -32603, message));
      case 'empty': return json(res, 200, { jsonrpc: '2.0', id, result: { content: [] } });
      case 'wrongShape': return json(res, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ unexpected: true, data: null }) }], structuredContent: { unexpected: true, data: null } } });
      default: return this.transportFault(res, fault, rule, message);
    }
  }

  // ----- plain HTTP endpoints -----

  private async endpoint(req: http.IncomingMessage, res: http.ServerResponse, name: string, url: URL) {
    const ep = this.config.endpoints.find((e) => e.name === name);
    if (!ep) return json(res, 404, { error: `No endpoint "${name}". Endpoints: ${this.config.endpoints.map((e) => e.name).join(', ')}` });
    let body: unknown = {};
    if (req.method !== 'GET' && req.method !== 'HEAD') { try { body = await readJson(req); } catch { body = {}; } }
    const args: Record<string, unknown> = { ...Object.fromEntries(url.searchParams), ...(body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {}) };
    const d = this.decide('http', name, args);
    const message = d.rule?.message ?? `${name} failed: the service is unavailable`;
    if (d.fault === 'slow') await sleep(d.rule?.delayMs ?? 5000);
    else if (d.fault === 'isError') return json(res, 200, { status: 'error', error: { message } });
    else if (d.fault === 'rpcError') return json(res, 500, { error: { code: 'InternalError', message } });
    else if (d.fault === 'empty') { res.writeHead(200, { 'content-type': 'application/json' }).end(); return; }
    else if (d.fault === 'wrongShape') return json(res, 200, { unexpected: true, data: null });
    else if (d.fault !== 'ok') return this.transportFault(res, d.fault, d.rule, message);
    json(res, ep.status ?? 200, fillArgs(ep.response, args));
  }

  /** Faults that look the same for MCP and plain HTTP. */
  private async transportFault(res: http.ServerResponse, fault: FaultKind, rule: LiveRule | undefined, message: string) {
    const status = HTTP_STATUS[fault];
    if (status) {
      const h: Record<string, string> = {};
      if (status === 429) h['retry-after'] = String(Math.ceil((rule?.delayMs ?? 30_000) / 1000));
      if (status === 401) h['www-authenticate'] = 'Bearer error="invalid_token"';
      return json(res, status, { error: { code: status, message } }, h);
    }
    if (fault === 'malformed') { res.writeHead(200, { 'content-type': 'application/json' }).end('{"jsonrpc":"2.0","result":{"content":[{"type":"text","te'); return; }
    if (fault === 'drop') { res.socket?.destroy(); return; }
    if (fault === 'timeout') {
      this.hanging.add(res);
      res.on('close', () => this.hanging.delete(res));
      await sleep(rule?.delayMs ?? 120_000);
      res.socket?.destroy();
      return;
    }
    json(res, 500, { error: { message } });
  }
}

function json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }).end(JSON.stringify(body));
}

function rpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > FAULT_LIMITS.bodyBytes) throw new FaultConfigError('Body too large');
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new FaultConfigError('The body is not valid JSON'); }
}
