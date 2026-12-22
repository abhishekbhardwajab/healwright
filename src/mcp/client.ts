import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { HttpClient, HttpStream } from '../integrations/http.js';
import { NetworkError } from '../integrations/http.js';
import { MCP_LIMITS, McpError, type McpToolInfo } from './types.js';

/**
 * A small MCP client: JSON-RPC 2.0 over the three standard transports.
 *
 * Written here rather than taken from the SDK so every byte to a workspace's
 * server goes through healwright's guarded HTTP client (public https only, the
 * DNS answer checked at connect time, no redirects, size and time limits).
 * Only what healwright uses is implemented: initialize, tools/list,
 * tools/call, resources/list, resources/read. Requests the server sends back
 * (sampling, elicitation) are refused politely; ping is answered.
 */

export const PROTOCOL_VERSION = '2025-11-25';
/** Versions this client can talk (newest first). A server may answer initialize with any of them. */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export interface JsonRpcRequest { jsonrpc: '2.0'; id: number | string; method: string; params?: unknown }
export interface JsonRpcNotification { jsonrpc: '2.0'; method: string; params?: unknown }
export interface JsonRpcResponse { jsonrpc: '2.0'; id: number | string | null; result?: unknown; error?: { code: number; message: string; data?: unknown } }
type Incoming = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

const isResponse = (m: Incoming): m is JsonRpcResponse => 'id' in m && !('method' in m);
const isRequest = (m: Incoming): m is JsonRpcRequest => 'id' in m && 'method' in m;

/** Answers to requests a server sends us. healwright offers no sampling, roots or elicitation. */
function answerServer(m: JsonRpcRequest): JsonRpcResponse {
  if (m.method === 'ping') return { jsonrpc: '2.0', id: m.id, result: {} };
  return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `healwright does not support ${m.method}` } };
}

// ---------------------------------------------------------------------------
// Server-sent events
// ---------------------------------------------------------------------------

export interface SseEvent { event: string; data: string; id?: string }

/** Incremental text/event-stream parser. */
export class SseParser {
  private buf = '';
  private data: string[] = [];
  private event = '';
  private id?: string;

  push(text: string): SseEvent[] {
    this.buf += text;
    const out: SseEvent[] = [];
    let nl: number;
    while ((nl = this.buf.search(/\r\n|\n|\r/)) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + (this.buf.startsWith('\r\n', nl) ? 2 : 1));
      if (line === '') {
        if (this.data.length) out.push({ event: this.event || 'message', data: this.data.join('\n'), ...(this.id !== undefined ? { id: this.id } : {}) });
        this.data = []; this.event = '';
        continue;
      }
      if (line.startsWith(':')) continue;
      const i = line.indexOf(':');
      const field = i < 0 ? line : line.slice(0, i);
      const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
      if (field === 'data') this.data.push(value);
      else if (field === 'event') this.event = value;
      else if (field === 'id') this.id = value;
    }
    if (this.buf.length > MCP_LIMITS.maxReplyBytes) throw new McpError('The server sent an event that is too large');
    return out;
  }
}

function parseMessages(text: string): Incoming[] {
  let v: unknown;
  try { v = JSON.parse(text); } catch { throw new McpError('The server sent something that is not JSON'); }
  const list = Array.isArray(v) ? v : [v];
  return list.filter((m) => m && typeof m === 'object' && (m as { jsonrpc?: unknown }).jsonrpc === '2.0') as Incoming[];
}

// ---------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------

export interface McpTransport {
  /** Sends a request and resolves with its response (errors included). */
  request(msg: JsonRpcRequest, timeoutMs: number): Promise<JsonRpcResponse>;
  notify(msg: JsonRpcNotification): Promise<void>;
  /** Called after initialize with the version agreed. */
  setProtocolVersion(v: string): void;
  close(): Promise<void>;
  /** Short description for messages: the host, or the command. */
  readonly label: string;
}

/** Headers for each request (sign-in). `fresh` asks for a new token after a 401. */
export type AuthHeaders = (fresh?: boolean) => Promise<Record<string, string>>;

const withTimeout = <T>(p: Promise<T>, ms: number, what: string, onTimeout?: () => void): Promise<T> => new Promise((resolve, reject) => {
  const t = setTimeout(() => { onTimeout?.(); reject(new McpError(`${what} took longer than ${Math.round(ms / 1000)} s`)); }, ms);
  p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
});

async function readAll(s: HttpStream, limit = 64 * 1024): Promise<string> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const c of s.chunks) { parts.push(c); n += c.length; if (n >= limit) { s.close(); break; } }
  return Buffer.concat(parts).toString('utf8');
}

function statusError(status: number, body: string, label: string): McpError {
  const detail = body.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (status === 401 || status === 403) return new McpError(`${label} refused the sign-in (HTTP ${status})${detail ? `: ${detail}` : ''}`);
  if (status === 404) return new McpError(`${label} has no MCP endpoint at this address (HTTP 404)`);
  if (status === 405) return new McpError(`${label} does not accept this transport (HTTP 405). Try the other HTTP transport.`);
  return new McpError(`${label} answered HTTP ${status}${detail ? `: ${detail}` : ''}`);
}

/**
 * Streamable HTTP: every message is a POST to one endpoint; a request's
 * answer is JSON, or an event stream that carries it (plus progress and
 * server requests) and then ends.
 */
export class StreamableHttpTransport implements McpTransport {
  private session?: string;
  private version?: string;
  readonly label: string;

  constructor(private url: string, private http: HttpClient, private auth: AuthHeaders = async () => ({})) {
    if (!http.open) throw new Error('This HTTP client cannot stream');
    this.label = (() => { try { return new URL(url).host; } catch { return 'the MCP server'; } })();
  }

  setProtocolVersion(v: string) { this.version = v; }

  private async post(msg: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse, idleMs: number, retried = false): Promise<HttpStream> {
    const headers: Record<string, string> = {
      ...(await this.auth(retried)),
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.session ? { 'mcp-session-id': this.session } : {}),
      ...(this.version ? { 'mcp-protocol-version': this.version } : {}),
    };
    const s = await this.http.open!(this.url, { method: 'POST', headers, body: JSON.stringify(msg), idleMs, maxBytes: MCP_LIMITS.maxReplyBytes });
    if (s.status === 401 && !retried) { s.close(); return this.post(msg, idleMs, true); }
    if (s.status === 404 && this.session && 'method' in msg && msg.method !== 'initialize') {
      s.close();
      throw new McpError('session expired', -32001);
    }
    return s;
  }

  async request(msg: JsonRpcRequest, timeoutMs: number): Promise<JsonRpcResponse> {
    let stream: HttpStream | undefined;
    const run = async (): Promise<JsonRpcResponse> => {
      stream = await this.post(msg, timeoutMs);
      const s = stream;
      if (s.status >= 300) throw statusError(s.status, await readAll(s), this.label);
      const sid = s.headers['mcp-session-id'];
      if (typeof sid === 'string' && sid) this.session = sid;
      const type = String(s.headers['content-type'] ?? '');
      if (/text\/event-stream/i.test(type)) {
        const p = new SseParser();
        for await (const c of s.chunks) {
          for (const ev of p.push(c.toString('utf8'))) {
            if (ev.event !== 'message' || !ev.data.trim()) continue;
            for (const m of parseMessages(ev.data)) {
              if (isResponse(m) && m.id === msg.id) { s.close(); return m; }
              if (isRequest(m)) await this.reply(answerServer(m));
            }
          }
        }
        throw new McpError(`${this.label} closed the event stream without answering ${msg.method}`);
      }
      const text = await readAll(s, MCP_LIMITS.maxReplyBytes);
      const found = parseMessages(text).find((m) => isResponse(m) && m.id === msg.id) as JsonRpcResponse | undefined;
      if (!found) throw new McpError(`${this.label} answered ${msg.method} without a JSON-RPC response`);
      return found;
    };
    return withTimeout(run(), timeoutMs, `${msg.method} on ${this.label}`, () => stream?.close());
  }

  private async reply(m: JsonRpcResponse) {
    try { const s = await this.post(m, 10_000); s.close(); } catch { /* best effort */ }
  }

  async notify(msg: JsonRpcNotification) {
    const s = await this.post(msg, 10_000);
    const body = s.status >= 300 ? await readAll(s) : '';
    s.close();
    if (s.status >= 300) throw statusError(s.status, body, this.label);
  }

  async close() {
    // Ending the session is a courtesy: servers also expire idle sessions.
    if (!this.session) return;
    try {
      const s = await this.http.open!(this.url, { method: 'DELETE', headers: { ...(await this.auth()), 'mcp-session-id': this.session, ...(this.version ? { 'mcp-protocol-version': this.version } : {}) }, idleMs: 5000 });
      s.close();
    } catch { /* ignore */ }
    this.session = undefined;
  }
}

/**
 * The older HTTP+SSE transport (2024-11-05): a long GET event stream that
 * first names the POST endpoint, then carries every answer.
 */
export class LegacySseTransport implements McpTransport {
  private stream?: HttpStream;
  private endpoint?: string;
  private waiting = new Map<number | string, (r: JsonRpcResponse) => void>();
  private failed?: Error;
  readonly label: string;

  constructor(private url: string, private http: HttpClient, private auth: AuthHeaders = async () => ({})) {
    if (!http.open) throw new Error('This HTTP client cannot stream');
    this.label = (() => { try { return new URL(url).host; } catch { return 'the MCP server'; } })();
  }

  setProtocolVersion() { /* the old transport has no version header */ }

  private async connect(timeoutMs: number) {
    if (this.endpoint) return;
    let s = await this.http.open!(this.url, { method: 'GET', headers: { ...(await this.auth()), accept: 'text/event-stream' }, idleMs: 15 * 60_000, maxBytes: 256 * 1024 * 1024 });
    if (s.status === 401) { s.close(); s = await this.http.open!(this.url, { method: 'GET', headers: { ...(await this.auth(true)), accept: 'text/event-stream' }, idleMs: 15 * 60_000, maxBytes: 256 * 1024 * 1024 }); }
    if (s.status >= 300) throw statusError(s.status, await readAll(s), this.label);
    if (!/text\/event-stream/i.test(String(s.headers['content-type'] ?? ''))) { s.close(); throw new McpError(`${this.label} did not answer with an event stream: is this an SSE endpoint (usually …/sse)?`); }
    this.stream = s;
    const gotEndpoint = new Promise<void>((resolve, reject) => {
      void (async () => {
        const p = new SseParser();
        try {
          for await (const c of s.chunks) {
            for (const ev of p.push(c.toString('utf8'))) {
              if (ev.event === 'endpoint') {
                const ep = new URL(ev.data.trim(), this.url);
                // The POST address must be on the same server: a hostile server must not make us post elsewhere.
                if (ep.origin !== new URL(this.url).origin) { reject(new McpError(`${this.label} named a message endpoint on another host (${ep.host})`)); s.close(); return; }
                this.endpoint = ep.href;
                resolve();
              } else if (ev.event === 'message' && ev.data.trim()) {
                for (const m of parseMessages(ev.data)) {
                  if (isResponse(m) && m.id !== null) { this.waiting.get(m.id)?.(m); this.waiting.delete(m.id); }
                  else if (isRequest(m)) void this.send(answerServer(m)).catch(() => {});
                }
              }
            }
          }
          throw new McpError(`${this.label} closed the event stream`);
        } catch (e) {
          this.failed = e as Error;
          reject(e);
          for (const [id, w] of this.waiting) w({ jsonrpc: '2.0', id, error: { code: -32000, message: (e as Error).message } });
          this.waiting.clear();
        }
      })();
    });
    await withTimeout(gotEndpoint, timeoutMs, `Connecting to ${this.label}`, () => s.close());
  }

  private async send(m: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse) {
    const r = await this.http.request(this.endpoint!, { method: 'POST', headers: { ...(await this.auth()), 'content-type': 'application/json' }, body: JSON.stringify(m) });
    if (r.status >= 300) throw statusError(r.status, r.text, this.label);
  }

  async request(msg: JsonRpcRequest, timeoutMs: number): Promise<JsonRpcResponse> {
    await this.connect(timeoutMs);
    if (this.failed) throw this.failed;
    const answer = new Promise<JsonRpcResponse>((resolve) => this.waiting.set(msg.id, resolve));
    await this.send(msg);
    return withTimeout(answer, timeoutMs, `${msg.method} on ${this.label}`, () => this.waiting.delete(msg.id));
  }

  async notify(msg: JsonRpcNotification) { await this.connect(15_000); await this.send(msg); }

  async close() { this.stream?.close(); this.stream = undefined; this.endpoint = undefined; }
}

/**
 * A local command speaking newline-delimited JSON-RPC. Only the operator's
 * catalog and a CLI user's own healwright.mcp.json can start one.
 */
export class StdioTransport implements McpTransport {
  private child?: ChildProcessWithoutNullStreams;
  private waiting = new Map<number | string, (r: JsonRpcResponse) => void>();
  private stderr = '';
  private exited?: string;
  readonly label: string;

  constructor(private o: { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }) {
    this.label = o.command.split(/[\\/]/).pop() ?? o.command;
  }

  setProtocolVersion() { /* not used on stdio */ }

  private start() {
    if (this.child) return;
    // Only PATH, HOME and what the entry names: the studio's own secrets stay out of the command's environment.
    const env: Record<string, string> = { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...(process.env.HOME ? { HOME: process.env.HOME } : {}), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), ...this.o.env };
    const child = spawn(this.o.command, this.o.args ?? [], { env, cwd: this.o.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false });
    this.child = child;
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      buf += d;
      if (buf.length > MCP_LIMITS.maxReplyBytes) { this.fail('sent a message that is too large'); return; }
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msgs: Incoming[];
        try { msgs = parseMessages(line); } catch { continue; } // servers sometimes print logs to stdout
        for (const m of msgs) {
          if (isResponse(m) && m.id !== null) { this.waiting.get(m.id)?.(m); this.waiting.delete(m.id); }
          else if (isRequest(m)) this.write(answerServer(m));
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => { this.stderr = (this.stderr + d).slice(-2000); });
    child.on('error', (e) => this.fail(`could not start: ${e.message}`));
    child.on('exit', (code, sig) => this.fail(`stopped (${sig ?? `exit code ${code}`})${this.stderr.trim() ? `: ${this.stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 300)}` : ''}`));
    child.stdin.on('error', () => { /* reported through exit */ });
  }

  private fail(why: string) {
    this.exited ??= `${this.label} ${why}`;
    for (const [id, w] of this.waiting) w({ jsonrpc: '2.0', id, error: { code: -32000, message: this.exited } });
    this.waiting.clear();
  }

  private write(m: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse) {
    if (this.exited) throw new McpError(this.exited);
    this.child!.stdin.write(JSON.stringify(m) + '\n');
  }

  async request(msg: JsonRpcRequest, timeoutMs: number): Promise<JsonRpcResponse> {
    this.start();
    const answer = new Promise<JsonRpcResponse>((resolve) => this.waiting.set(msg.id, resolve));
    this.write(msg);
    return withTimeout(answer, timeoutMs, `${msg.method} on ${this.label}`, () => this.waiting.delete(msg.id));
  }

  async notify(msg: JsonRpcNotification) { this.start(); this.write(msg); }

  async close() {
    const c = this.child;
    this.child = undefined;
    if (!c || c.exitCode !== null) return;
    c.stdin.end();
    const t = setTimeout(() => c.kill('SIGKILL'), 2000);
    c.once('exit', () => clearTimeout(t));
    c.kill('SIGTERM');
  }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface RawCallResult {
  content?: Array<{ type: string; text?: string; [k: string]: unknown }>;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface McpResourceInfo { uri: string; name: string; title?: string; description?: string; mimeType?: string }

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');

/** Keeps only the fields healwright uses from a listed tool, with sane sizes. */
export function cleanTool(t: unknown): McpToolInfo | undefined {
  if (!t || typeof t !== 'object') return undefined;
  const o = t as Record<string, unknown>;
  const name = str(o.name, 128);
  if (!name) return undefined;
  const schema = o.inputSchema && typeof o.inputSchema === 'object' && !Array.isArray(o.inputSchema) ? o.inputSchema as Record<string, unknown> : { type: 'object' };
  const sizeOk = (v: unknown) => JSON.stringify(v).length <= 64_000;
  const a = o.annotations && typeof o.annotations === 'object' ? o.annotations as Record<string, unknown> : undefined;
  const bool = (v: unknown) => (typeof v === 'boolean' ? v : undefined);
  const annotations = a ? Object.fromEntries(Object.entries({
    title: str(a.title, 200) || undefined, readOnlyHint: bool(a.readOnlyHint), destructiveHint: bool(a.destructiveHint), idempotentHint: bool(a.idempotentHint), openWorldHint: bool(a.openWorldHint),
  }).filter(([, v]) => v !== undefined)) : undefined;
  return {
    name,
    ...(str(o.title, 200) ? { title: str(o.title, 200) } : {}),
    description: str(o.description, 8000),
    inputSchema: sizeOk(schema) ? schema : { type: 'object', description: '(schema too large to keep)' },
    ...(o.outputSchema && typeof o.outputSchema === 'object' && sizeOk(o.outputSchema) ? { outputSchema: o.outputSchema as Record<string, unknown> } : {}),
    ...(annotations && Object.keys(annotations).length ? { annotations } : {}),
  };
}

export class McpClient {
  private nextId = 1;
  serverInfo?: { name: string; version: string; protocolVersion: string; instructions?: string };

  constructor(readonly transport: McpTransport, private o: { timeoutMs?: number } = {}) {}

  private get timeout() { return this.o.timeoutMs ?? MCP_LIMITS.defaultTimeoutSec * 1000; }

  private async call<T>(method: string, params: unknown, timeoutMs = this.timeout): Promise<T> {
    const r = await this.transport.request({ jsonrpc: '2.0', id: this.nextId++, method, ...(params === undefined ? {} : { params }) }, timeoutMs);
    if (r.error) throw new McpError(`${this.transport.label}: ${String(r.error.message ?? 'error').slice(0, 500)}`, r.error.code);
    return (r.result ?? {}) as T;
  }

  async initialize(): Promise<NonNullable<McpClient['serverInfo']>> {
    const r = await this.call<{ protocolVersion?: string; serverInfo?: { name?: string; version?: string }; instructions?: string; capabilities?: Record<string, unknown> }>('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'healwright', version: '1.0.0' },
    }, Math.min(this.timeout, 30_000));
    const v = String(r.protocolVersion ?? '');
    if (!PROTOCOL_VERSIONS.includes(v)) throw new McpError(`${this.transport.label} speaks MCP ${v || '(unknown version)'}; healwright speaks ${PROTOCOL_VERSIONS.join(', ')}`);
    this.transport.setProtocolVersion(v);
    await this.transport.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });
    this.serverInfo = { name: str(r.serverInfo?.name, 200) || this.transport.label, version: str(r.serverInfo?.version, 50), protocolVersion: v, ...(str(r.instructions, 4000) ? { instructions: str(r.instructions, 4000) } : {}) };
    return this.serverInfo;
  }

  async listTools(): Promise<McpToolInfo[]> {
    const out: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = await this.call<{ tools?: unknown[]; nextCursor?: string }>('tools/list', cursor ? { cursor } : {});
      for (const t of r.tools ?? []) { const c = cleanTool(t); if (c && !out.some((x) => x.name === c.name)) out.push(c); }
      if (out.length >= MCP_LIMITS.toolsPerServer || !r.nextCursor) break;
      cursor = r.nextCursor;
    }
    return out.slice(0, MCP_LIMITS.toolsPerServer);
  }

  callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<RawCallResult> {
    return this.call<RawCallResult>('tools/call', { name, arguments: args }, timeoutMs);
  }

  async listResources(): Promise<McpResourceInfo[]> {
    const r = await this.call<{ resources?: unknown[] }>('resources/list', {});
    return (r.resources ?? []).slice(0, 200).flatMap((x) => {
      const o = (x ?? {}) as Record<string, unknown>;
      const uri = str(o.uri, 2000);
      return uri ? [{ uri, name: str(o.name, 200) || uri, ...(str(o.title, 200) ? { title: str(o.title, 200) } : {}), ...(str(o.description, 1000) ? { description: str(o.description, 1000) } : {}), ...(str(o.mimeType, 100) ? { mimeType: str(o.mimeType, 100) } : {}) }] : [];
    });
  }

  async readResource(uri: string): Promise<{ text: string; mimeType?: string }> {
    const r = await this.call<{ contents?: Array<{ text?: string; mimeType?: string; blob?: string }> }>('resources/read', { uri });
    const parts = (r.contents ?? []).filter((c) => typeof c.text === 'string');
    if (!parts.length) throw new McpError('That resource has no text content');
    return { text: parts.map((c) => c.text).join('\n\n'), mimeType: parts[0].mimeType };
  }

  close() { return this.transport.close(); }
}

/** A friendly message from any failure while talking to a server. */
export function mcpErrorMessage(e: unknown): string {
  if (e instanceof McpError || e instanceof NetworkError) return e.message;
  return `MCP call failed: ${(e as Error).message ?? String(e)}`;
}
