import { readFileSync } from 'node:fs';
import type { HttpClient } from '../integrations/http.js';
import { seal, unseal, type KeyProvider, type Sealed } from '../store/crypto.js';
import { LegacySseTransport, McpClient, StdioTransport, StreamableHttpTransport, type AuthHeaders, type McpResourceInfo, type McpTransport } from './client.js';
import { toCallResult, toolBlocked } from './tools.js';
import { MCP_KEY, MCP_LIMITS, MCP_SECRET_FIELDS, MCP_TRANSPORTS, McpError, type McpAuthConfig, type McpCallResult, type McpCatalogEntry, type McpServer, type McpToolInfo } from './types.js';

/**
 * Talking to a workspace's MCP servers: sign-in, connections (kept open for
 * a few minutes and reused), tool calls with the workspace's permissions.
 */

/** What test steps need: call a tool of a server by key. The studio and the CLI each provide one. */
export interface McpStepRunner {
  call(key: string, tool: string, args: Record<string, unknown>, o?: { timeoutMs?: number }): Promise<McpCallResult & { server: string }>;
  /** Tool definition, to check required arguments before calling. */
  tool?(key: string, tool: string): McpToolInfo | undefined;
}

/** Persistence port (JsonFileStore implements it; a database adapter keys rows by tenant and workspace). */
export interface McpStore {
  listMcpServers(workspaceId?: string): McpServer[];
  getMcpServer(id: string): McpServer | undefined;
  saveMcpServer(s: McpServer): McpServer;
  deleteMcpServer(id: string): boolean;
}

// ---------------------------------------------------------------------------
// Secrets: sealed per tenant, bound to the workspace, the server and its host
// ---------------------------------------------------------------------------

export const hostOf = (url?: string) => { try { return url ? new URL(url).host.toLowerCase() : ''; } catch { return ''; } };

export function sealMcpSecrets(keys: KeyProvider, tenant: string, s: Pick<McpServer, 'id' | 'workspaceId' | 'url'>, secrets: Record<string, string>): Sealed | undefined {
  const clean = Object.fromEntries(Object.entries(secrets).filter(([, v]) => typeof v === 'string' && v !== ''));
  if (!Object.keys(clean).length) return undefined;
  return seal(JSON.stringify({ v: 1, kind: 'mcp-server', serverId: s.id, workspaceId: s.workspaceId, host: hostOf(s.url), secrets: clean }), keys, tenant);
}

export function openMcpSecrets(keys: KeyProvider, tenant: string, s: Pick<McpServer, 'id' | 'workspaceId' | 'url' | 'secrets'>): Record<string, string> {
  if (!s.secrets) return {};
  const o = JSON.parse(unseal(s.secrets, keys, tenant)) as { kind: string; serverId: string; workspaceId: string; host: string; secrets: Record<string, string> };
  // A blob copied onto another server, workspace or address does not open.
  if (o.kind !== 'mcp-server' || o.serverId !== s.id || o.workspaceId !== s.workspaceId || o.host !== hostOf(s.url)) throw new Error('MCP secrets do not belong to this server');
  return o.secrets;
}

/** Replaces each secret value with ••••. Unlike alert redaction, URLs in results are kept: they are the data. */
export function maskValues(text: string, values: string[]): string {
  let out = text;
  for (const v of values) if (v && v.length >= 4) out = out.split(v).join('••••');
  return out;
}

// ---------------------------------------------------------------------------
// ${ENV} references (catalog and CLI files)
// ---------------------------------------------------------------------------

const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export function fillEnv(v: string, env: NodeJS.ProcessEnv, where: string): string {
  return v.replace(ENV_REF, (_m, name: string) => {
    const x = env[name];
    if (x === undefined) throw new McpError(`${where}: environment variable ${name} is not set`);
    return x;
  });
}
const fillAll = (o: Record<string, string> | undefined, env: NodeJS.ProcessEnv, where: string) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, fillEnv(String(v), env, `${where}.${k}`)]));

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------

/** Header names a sign-in may not set (they would break or redirect the request). */
const RESERVED_HEADERS = new Set(['host', 'content-length', 'content-type', 'accept', 'connection', 'transfer-encoding', 'cookie', 'mcp-session-id', 'mcp-protocol-version', 'te', 'upgrade', 'proxy-authorization']);
export const validHeaderName = (h: string) => /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/.test(h) && !RESERVED_HEADERS.has(h.toLowerCase());

/** Builds the per-request headers for a server's sign-in. OAuth tokens are cached until shortly before they expire. */
export function authHeaders(auth: McpAuthConfig, secrets: Record<string, string>, http: HttpClient): AuthHeaders {
  let token: { value: string; until: number } | undefined;
  return async (fresh) => {
    switch (auth.kind) {
      case 'none': return {};
      case 'bearer': return secrets.token ? { authorization: `Bearer ${secrets.token}` } : {};
      case 'header': return auth.headerName && secrets.value ? { [auth.headerName]: secrets.value } : {};
      case 'oauth-client': {
        if (!fresh && token && token.until > Date.now()) return { authorization: `Bearer ${token.value}` };
        if (!auth.tokenUrl || !auth.clientId || !secrets.clientSecret) throw new McpError('OAuth sign-in needs a token URL, a client id and a client secret');
        const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: auth.clientId, client_secret: secrets.clientSecret, ...(auth.scope ? { scope: auth.scope } : {}), ...(auth.audience ? { audience: auth.audience } : {}) });
        const r = await http.request(auth.tokenUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: form.toString() });
        let o: { access_token?: string; expires_in?: number; error?: string; error_description?: string } = {};
        try { o = JSON.parse(r.text); } catch { /* reported below */ }
        if (r.status >= 300 || !o.access_token) throw new McpError(`The OAuth token URL refused the client credentials (HTTP ${r.status}${o.error ? `: ${o.error}${o.error_description ? ` - ${String(o.error_description).slice(0, 200)}` : ''}` : ''})`);
        token = { value: o.access_token, until: Date.now() + Math.max(30, Number(o.expires_in) || 300) * 1000 - 30_000 };
        return { authorization: `Bearer ${token.value}` };
      }
    }
  };
}

// ---------------------------------------------------------------------------
// The operator's catalog (MCP_SERVERS_FILE)
// ---------------------------------------------------------------------------

export class McpConfigError extends Error {}

/**
 * MCP_SERVERS_FILE: servers the operator offers to every workspace.
 *
 *   { "servers": [
 *       { "id": "jira", "name": "Company Jira", "transport": "http", "url": "https://mcp.example.com/jira", "headers": { "Authorization": "Bearer ${JIRA_MCP_TOKEN}" } },
 *       { "id": "testdata", "name": "Test data", "transport": "stdio", "command": "node", "args": ["/opt/testdata-mcp/index.js"], "env": { "DB_URL": "${TESTDATA_DB}" } } ] }
 */
export function parseCatalog(raw: unknown): McpCatalogEntry[] {
  const list = (raw as { servers?: unknown })?.servers;
  if (!Array.isArray(list)) throw new McpConfigError('expected { "servers": [ ... ] }');
  const ids = new Set<string>();
  return list.slice(0, 100).map((x, i) => {
    const o = (x ?? {}) as Record<string, unknown>;
    const where = `servers[${i}]`;
    const id = String(o.id ?? '');
    if (!MCP_KEY.test(id) || ids.has(id)) throw new McpConfigError(`${where}.id must be a unique short name (lower case, digits, - or _)`);
    ids.add(id);
    const transport = String(o.transport ?? (o.command ? 'stdio' : 'http')) as McpCatalogEntry['transport'];
    if (!MCP_TRANSPORTS.includes(transport)) throw new McpConfigError(`${where}.transport must be http, sse or stdio`);
    if (transport === 'stdio' && typeof o.command !== 'string') throw new McpConfigError(`${where}: a stdio server needs a command`);
    if (transport !== 'stdio' && typeof o.url !== 'string') throw new McpConfigError(`${where}: an ${transport} server needs a url`);
    const rec = (v: unknown, k: string) => {
      if (v === undefined) return undefined;
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new McpConfigError(`${where}.${k} must be an object`);
      return Object.fromEntries(Object.entries(v).map(([a, b]) => [a, String(b)]));
    };
    const headers = rec(o.headers, 'headers');
    for (const h of Object.keys(headers ?? {})) if (!validHeaderName(h)) throw new McpConfigError(`${where}.headers: "${h}" cannot be set`);
    return {
      id, name: String(o.name ?? id).slice(0, 80), ...(o.description ? { description: String(o.description).slice(0, 500) } : {}), transport,
      ...(typeof o.url === 'string' ? { url: o.url } : {}), ...(headers ? { headers } : {}),
      ...(typeof o.command === 'string' ? { command: o.command } : {}), ...(Array.isArray(o.args) ? { args: o.args.map(String) } : {}),
      ...(rec(o.env, 'env') ? { env: rec(o.env, 'env') } : {}), ...(typeof o.cwd === 'string' ? { cwd: o.cwd } : {}),
      ...(typeof o.key === 'string' && MCP_KEY.test(o.key) ? { key: o.key } : {}),
    };
  });
}

export function catalogFromEnv(env: NodeJS.ProcessEnv = process.env): McpCatalogEntry[] {
  const f = env.MCP_SERVERS_FILE;
  if (!f) return [];
  try { return parseCatalog(JSON.parse(readFileSync(f, 'utf8'))); } catch (e) { throw new Error(`MCP_SERVERS_FILE (${f}): ${(e as Error).message}`); }
}

// ---------------------------------------------------------------------------
// Transports for a server
// ---------------------------------------------------------------------------

export interface TransportSpec {
  transport: McpServer['transport'];
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Static headers (catalog / CLI file), on top of the sign-in. */
  headers?: Record<string, string>;
}

export function makeTransport(spec: TransportSpec, http: HttpClient, auth: AuthHeaders): McpTransport {
  const headers: AuthHeaders = async (fresh) => ({ ...(spec.headers ?? {}), ...(await auth(fresh)) });
  if (spec.transport === 'stdio') return new StdioTransport({ command: spec.command!, args: spec.args, env: spec.env, cwd: spec.cwd });
  if (spec.transport === 'sse') return new LegacySseTransport(spec.url!, http, headers);
  return new StreamableHttpTransport(spec.url!, http, headers);
}

/** Opens a client, initializes it, and retries once with a fresh session when the server forgot ours. */
export class Connection {
  private client?: McpClient;
  lastUsed = Date.now();

  constructor(private make: () => McpTransport, private timeoutMs: number) {}

  async get(): Promise<McpClient> {
    this.lastUsed = Date.now();
    if (!this.client) {
      const c = new McpClient(this.make(), { timeoutMs: this.timeoutMs });
      try { await c.initialize(); } catch (e) { await c.close().catch(() => {}); throw e; }
      this.client = c;
    }
    return this.client;
  }

  async use<T>(fn: (c: McpClient) => Promise<T>): Promise<T> {
    try { return await fn(await this.get()); } catch (e) {
      if (e instanceof McpError && e.code === -32001) { await this.close(); return fn(await this.get()); }
      throw e;
    }
  }

  async close() { const c = this.client; this.client = undefined; await c?.close().catch(() => {}); }
}

// ---------------------------------------------------------------------------
// The studio service
// ---------------------------------------------------------------------------

export interface McpServiceOptions {
  store: McpStore;
  keys: KeyProvider;
  tenant: string;
  /** Guarded client: public https only, unless the host is in MCP_ALLOWED_HOSTS. */
  http: HttpClient;
  catalog?: McpCatalogEntry[];
  env?: NodeJS.ProcessEnv;
  /** Close connections unused for this long. Default 5 minutes. */
  idleMs?: number;
}

export class McpService {
  private conns = new Map<string, { at: number; conn: Connection }>();
  private sweeper: NodeJS.Timeout;

  constructor(private o: McpServiceOptions) {
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  get catalog() { return this.o.catalog ?? []; }
  get http() { return this.o.http; }

  secretsOf(s: McpServer): Record<string, string> { return openMcpSecrets(this.o.keys, this.o.tenant, s); }
  seal(s: Pick<McpServer, 'id' | 'workspaceId' | 'url'>, secrets: Record<string, string>) { return sealMcpSecrets(this.o.keys, this.o.tenant, s, secrets); }

  /** Address, command and headers of a server (catalog entries resolve their ${ENV} references here). */
  spec(s: McpServer): TransportSpec {
    if (s.catalogId) {
      const c = this.catalog.find((x) => x.id === s.catalogId);
      if (!c) throw new McpError(`${s.name}: the server's administrator no longer offers it`);
      const env = this.o.env ?? process.env;
      return { transport: c.transport, url: c.url, command: c.command, args: c.args, cwd: c.cwd, env: fillAll(c.env, env, `${c.id}.env`), headers: fillAll(c.headers, env, `${c.id}.headers`) };
    }
    if (s.transport === 'stdio') throw new McpError(`${s.name}: only the administrator's catalog can run a local command`);
    if (!s.url) throw new McpError(`${s.name} has no address`);
    this.o.http.checkUrl(s.url);
    return { transport: s.transport, url: s.url };
  }

  /** Values to mask in anything shown from this server. */
  private maskList(s: McpServer, secrets: Record<string, string>): string[] {
    const list = Object.values(secrets);
    try { const sp = this.spec(s); list.push(...Object.values(sp.headers ?? {}), ...Object.values(sp.env ?? {})); } catch { /* reported elsewhere */ }
    return list.filter((v) => v && v.length >= 4);
  }

  /** A one-off connection (for testing settings before they are saved). Close it after use. */
  open(s: McpServer, secrets: Record<string, string>): Connection {
    const timeout = Math.min(MCP_LIMITS.maxTimeoutSec, s.timeoutSec || MCP_LIMITS.defaultTimeoutSec) * 1000;
    return new Connection(() => makeTransport(this.spec(s), this.o.http, authHeaders(s.auth, secrets, this.o.http)), timeout);
  }

  private conn(s: McpServer): Connection {
    const hit = this.conns.get(s.id);
    if (hit && hit.at === s.updatedAt) return hit.conn;
    void hit?.conn.close();
    const conn = this.open(s, this.secretsOf(s));
    this.conns.set(s.id, { at: s.updatedAt, conn });
    return conn;
  }

  /** Lists the server's tools now. */
  async listTools(s: McpServer, secrets?: Record<string, string>) {
    const own = secrets ? this.open(s, secrets) : undefined;
    const c = own ?? this.conn(s);
    try {
      return await c.use(async (cl) => ({ tools: await cl.listTools(), serverInfo: cl.serverInfo! }));
    } catch (e) { throw this.masked(e, s, secrets ?? this.safeSecrets(s)); } finally { await own?.close(); }
  }

  async listResources(s: McpServer): Promise<McpResourceInfo[]> {
    try { return await this.conn(s).use((c) => c.listResources()); } catch (e) { throw this.masked(e, s, this.safeSecrets(s)); }
  }

  async readResource(s: McpServer, uri: string) {
    try { return await this.conn(s).use((c) => c.readResource(uri)); } catch (e) { throw this.masked(e, s, this.safeSecrets(s)); }
  }

  /**
   * Calls a tool. `use` is checked against the workspace's permissions
   * ("try" is an owner trying any listed tool on the settings page).
   */
  async call(s: McpServer, tool: string, args: Record<string, unknown>, use: 'tests' | 'ai' | 'try', timeoutMs?: number): Promise<McpCallResult> {
    if (use !== 'try') { const why = toolBlocked(s, tool, use); if (why) throw new McpError(why); }
    else if (!s.tools.some((t) => t.name === tool)) throw new McpError(`${s.name} has no tool "${tool}"`);
    const secrets = this.safeSecrets(s);
    const t0 = Date.now();
    const limit = Math.min(MCP_LIMITS.maxTimeoutSec * 1000, timeoutMs ?? (s.timeoutSec || MCP_LIMITS.defaultTimeoutSec) * 1000);
    try {
      const raw = await this.conn(s).use((c) => c.callTool(tool, args, limit));
      const r = toCallResult(raw, Date.now() - t0);
      const mask = this.maskList(s, secrets);
      if (!mask.length) return r;
      let json = r.json;
      if (json !== undefined) { try { json = JSON.parse(maskValues(JSON.stringify(json), mask)); } catch { json = undefined; } }
      const { json: _raw, ...rest } = r;
      return { ...rest, text: maskValues(r.text, mask), ...(json !== undefined ? { json } : {}) };
    } catch (e) { throw this.masked(e, s, secrets); }
  }

  /** Step runner for one workspace's tests. */
  runnerFor(workspaceId: string): McpStepRunner {
    const find = (key: string) => {
      const s = this.o.store.listMcpServers(workspaceId).find((x) => x.key === key);
      if (!s) throw new McpError(`This workspace has no MCP server "${key}" (MCP servers page)`);
      return s;
    };
    return {
      call: async (key, tool, args, o) => { const s = find(key); return { ...(await this.call(s, tool, args, 'tests', o?.timeoutMs)), server: s.name }; },
      tool: (key, tool) => this.o.store.listMcpServers(workspaceId).find((x) => x.key === key)?.tools.find((t) => t.name === tool),
    };
  }

  private safeSecrets(s: McpServer) { try { return this.secretsOf(s); } catch { throw new McpError(`${s.name}: its saved secrets cannot be opened (the data key changed); enter them again`); } }

  private masked(e: unknown, s: McpServer, secrets: Record<string, string>): Error {
    const m = (e as Error).message ?? String(e);
    const mask = this.maskList(s, secrets);
    return e instanceof McpError ? new McpError(maskValues(m, mask), e.code) : new McpError(maskValues(m, mask));
  }

  /** Drops the cached connection (settings changed or server removed). */
  forget(id: string) { const c = this.conns.get(id); this.conns.delete(id); void c?.conn.close(); }

  private sweep() {
    const idle = this.o.idleMs ?? 5 * 60_000;
    for (const [id, c] of this.conns) if (Date.now() - c.conn.lastUsed > idle) this.forget(id);
  }

  async close() { clearInterval(this.sweeper); await Promise.all([...this.conns.values()].map((c) => c.conn.close())); this.conns.clear(); }
}

/** Exposed for tests: the secret fields a sign-in kind takes. */
export const secretFieldsFor = (a: McpAuthConfig) => MCP_SECRET_FIELDS[a.kind];
