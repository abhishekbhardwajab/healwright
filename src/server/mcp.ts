import type express from 'express';
import type { Store } from '../store/Store.js';
import type { Access } from '../team/access.js';
import { HttpError, notFound } from '../team/access.js';
import type { Principal } from '../team/auth.js';
import { newId } from '../model/actions.js';
import { NetworkError } from '../integrations/http.js';
import { secretHint } from '../integrations/secrets.js';
import type { AiModel } from '../ai/types.js';
import { PromptedModel } from '../ai/model.js';
import { AiUnavailableError } from '../ai/types.js';
import { mcpErrorMessage } from '../mcp/client.js';
import { gatherContext, gatherDocument, type GatherTool } from '../mcp/gather.js';
import { hostOf, validHeaderName, type McpService } from '../mcp/service.js';
import { exampleArguments, isReadOnly, McpArgumentError, resultText, toolBlocked, toolPin, toolState, defaultPolicy, buildArguments } from '../mcp/tools.js';
import { MCP_AUTH_KINDS, MCP_KEY, MCP_LIMITS, MCP_SECRET_FIELDS, McpError, type McpAuthConfig, type McpServer, type PublicMcpServer } from '../mcp/types.js';
import { cleanText } from '../planner/text.js';
import { docSummary, MAX_DOC_CHARS, MAX_DOCS_PER_WORKSPACE } from './planner.js';
import { DOC_KINDS, type DocKind } from '../planner/types.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface McpPolicy {
  /** Workspace owners may connect servers of their own (http / sse). Default true; MCP_WORKSPACE_SERVERS=off leaves only the catalog. */
  workspaceServers: boolean;
  /** Private hosts workspace servers may reach (MCP_ALLOWED_HOSTS). Shown so owners know why a URL is refused. */
  allowedHosts: string[];
}

export interface McpRouteDeps {
  store: Store;
  access: Access;
  wrap: Wrap;
  who: (req: express.Request) => Principal;
  mcp: McpService;
  policy: McpPolicy;
  aiFor: (workspaceId: string) => AiModel | undefined;
  broadcastTo: (workspaceId: string, msg: object) => void;
  /** Throws when the workspace has the test planner off. */
  needPlanner?: (workspaceId: string) => void;
}

const str = (v: unknown, what: string, max: number, required = false): string | undefined => {
  if (v === undefined || v === null || v === '') { if (required) throw new HttpError(400, `${what} is required`); return undefined; }
  if (typeof v !== 'string' && typeof v !== 'number') throw new HttpError(400, `${what} must be text`);
  const s = String(v).trim();
  if (s.length > max) throw new HttpError(400, `${what} is too long (max ${max} characters)`);
  if (required && !s) throw new HttpError(400, `${what} is required`);
  return s || undefined;
};

/** What each role may see of a server. Secrets never leave; viewers do not see addresses or sign-in settings. */
export function publicServer(s: McpServer, role: 'viewer' | 'editor' | 'owner'): PublicMcpServer & { toolStates: Record<string, string>; host: string } {
  const { secrets: _s, ...rest } = s;
  const toolStates = Object.fromEntries([...new Set([...s.tools.map((t) => t.name), ...Object.keys(s.policies)])].map((n) => [n, toolState(s, n)]));
  const base = { ...rest, toolStates, host: hostOf(s.url) };
  if (role === 'owner') return base;
  return { ...base, url: role === 'editor' ? base.url : undefined, auth: { kind: s.auth.kind }, secretHints: {}, lastCheck: role === 'editor' ? s.lastCheck : undefined };
}

/**
 * Company MCP servers of a workspace.
 *
 *   viewer  see which servers and tools are connected and what each tool is allowed for
 *   editor  see addresses; call tools that are allowed in tests (to try them while writing a step);
 *           list and read resources; add planner documents from MCP; let the AI gather context
 *   owner   add, change and remove servers; refresh their tools; approve tools for tests and the AI; try any tool
 */
export function mountMcpRoutes(app: express.Express, d: McpRouteDeps) {
  const { store, access, wrap, who, mcp } = d;
  const roleOf = (p: Principal, ws: string): 'viewer' | 'editor' | 'owner' => (access.can(p, ws, 'owner') ? 'owner' : access.can(p, ws, 'editor') ? 'editor' : 'viewer');
  const workspace = (req: express.Request, need: 'viewer' | 'editor' | 'owner') => {
    access.require(who(req), req.params.id, need);
    if (!store.getWorkspace(req.params.id)) throw notFound('workspace');
    return req.params.id;
  };
  const server = (req: express.Request, need: 'viewer' | 'editor' | 'owner') => {
    const ws = workspace(req, need);
    const s = store.getMcpServer(req.params.sid);
    if (!s || s.workspaceId !== ws) throw notFound('MCP server');
    return s;
  };
  const changed = (ws: string) => d.broadcastTo(ws, { t: 'mcpChanged', workspaceId: ws });
  const asHttp = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    try { return await fn(); } catch (e) {
      if (e instanceof McpError || e instanceof NetworkError || e instanceof McpArgumentError) throw new HttpError(400, e.message);
      throw e;
    }
  };

  /** Address, transport, sign-in and secrets from a request body, merged with what is saved. */
  const applyBody = (cur: McpServer, body: Record<string, unknown>, by: string): McpServer => {
    const next: McpServer = { ...cur, updatedAt: Date.now(), updatedBy: by };
    if (body.name !== undefined) next.name = str(body.name, 'Name', 80, true)!;
    if (body.description !== undefined) next.description = str(body.description, 'Description', 500);
    if (body.enabled !== undefined) next.enabled = body.enabled === true;
    if (body.timeoutSec !== undefined) {
      const n = Number(body.timeoutSec);
      if (!Number.isInteger(n) || n < 1 || n > MCP_LIMITS.maxTimeoutSec) throw new HttpError(400, `timeoutSec must be 1 to ${MCP_LIMITS.maxTimeoutSec}`);
      next.timeoutSec = n;
    }
    if (body.key !== undefined) {
      const key = typeof body.key === 'string' ? body.key.trim() : '';
      if (!MCP_KEY.test(key)) throw new HttpError(400, 'Key must be a short lower-case name, like "orders" or "test-data"');
      if (store.listMcpServers(cur.workspaceId).some((x) => x.key === key && x.id !== cur.id)) throw new HttpError(400, `Another server in this workspace already uses the key "${key}"`);
      next.key = key;
    }
    const touchesConnection = ['url', 'transport', 'auth', 'secrets'].some((k) => body[k] !== undefined);
    if (cur.catalogId) {
      if (touchesConnection) throw new HttpError(400, 'This server comes from the administrator\'s catalog: its address and sign-in cannot be changed here');
      return next;
    }
    if (!touchesConnection) return next;
    if (body.transport !== undefined) {
      if (body.transport !== 'http' && body.transport !== 'sse') throw new HttpError(400, 'transport must be http (Streamable HTTP) or sse (the older HTTP+SSE transport). Local commands (stdio) can only come from the administrator\'s catalog.');
      next.transport = body.transport;
    }
    if (body.url !== undefined) {
      const url = str(body.url, 'URL', 2000, true)!;
      try { mcp.http.checkUrl(url); } catch (e) { throw new HttpError(400, (e as Error).message.replace('INTEGRATION_ALLOWED_HOSTS', 'MCP_ALLOWED_HOSTS')); }
      next.url = url;
    }
    if (body.auth !== undefined) {
      const a = (body.auth ?? {}) as Record<string, unknown>;
      const kind = (typeof a.kind === 'string' ? a.kind : a.kind === undefined ? 'none' : '') as McpAuthConfig['kind'];
      if (!MCP_AUTH_KINDS.includes(kind)) throw new HttpError(400, `auth.kind must be one of ${MCP_AUTH_KINDS.join(', ')}`);
      const auth: McpAuthConfig = { kind };
      if (kind === 'header') {
        auth.headerName = str(a.headerName, 'Header name', 100, true);
        if (!validHeaderName(auth.headerName!)) throw new HttpError(400, `"${auth.headerName}" cannot be used as the sign-in header`);
      }
      if (kind === 'oauth-client') {
        auth.tokenUrl = str(a.tokenUrl, 'Token URL', 2000, true);
        try { mcp.http.checkUrl(auth.tokenUrl!); } catch (e) { throw new HttpError(400, `Token URL: ${(e as Error).message}`); }
        auth.clientId = str(a.clientId, 'Client id', 500, true);
        auth.scope = str(a.scope, 'Scope', 1000);
        auth.audience = str(a.audience, 'Audience', 1000);
      }
      next.auth = auth;
    }
    // Saved secrets are kept only for the same host and sign-in kind: they must never be replayed to another address.
    let secrets: Record<string, string> = {};
    let hints: Record<string, string> = {};
    if (cur.secrets && hostOf(cur.url) === hostOf(next.url) && cur.auth.kind === next.auth.kind && (cur.auth.tokenUrl ?? '') === (next.auth.tokenUrl ?? '')) {
      try { secrets = mcp.secretsOf(cur); hints = { ...cur.secretHints }; } catch { /* key rotated: enter again */ }
    }
    const patch = body.secrets && typeof body.secrets === 'object' && !Array.isArray(body.secrets) ? body.secrets as Record<string, unknown> : {};
    const fields = MCP_SECRET_FIELDS[next.auth.kind];
    for (const [k, v] of Object.entries(patch)) {
      if (!fields.includes(k)) continue;
      if (v === null || v === '') { delete secrets[k]; delete hints[k]; continue; }
      if (typeof v !== 'string' || v.length > 8000) throw new HttpError(400, `${k} must be text up to 8000 characters`);
      secrets[k] = v.trim(); hints[k] = secretHint(v.trim());
    }
    for (const k of Object.keys(secrets)) if (!fields.includes(k)) { delete secrets[k]; delete hints[k]; }
    next.secrets = mcp.seal(next, secrets);
    next.secretHints = hints;
    // A new address is a new server as far as approvals go: tools must be listed and approved again.
    if (hostOf(cur.url) && hostOf(cur.url) !== hostOf(next.url)) { next.tools = []; next.policies = {}; next.serverInfo = undefined; next.toolsAt = undefined; }
    return next;
  };

  const refresh = async (s: McpServer, by: string): Promise<McpServer> => {
    try {
      const { tools, serverInfo } = await mcp.listTools(s);
      const policies = { ...s.policies };
      for (const t of tools) if (!policies[t.name]) { const p = defaultPolicy(t, by); if (p) policies[t.name] = p; }
      const changedTools = tools.filter((t) => s.policies[t.name] && s.policies[t.name].pin !== toolPin(t)).map((t) => t.name);
      const detail = `Connected to ${serverInfo.name}${serverInfo.version ? ` ${serverInfo.version}` : ''} (MCP ${serverInfo.protocolVersion}): ${tools.length} tool${tools.length === 1 ? '' : 's'}${changedTools.length ? `; changed since approval: ${changedTools.join(', ')}` : ''}`;
      return store.saveMcpServer({ ...s, tools, toolsAt: Date.now(), serverInfo, policies, lastCheck: { at: Date.now(), ok: true, detail } });
    } catch (e) {
      store.saveMcpServer({ ...s, lastCheck: { at: Date.now(), ok: false, detail: mcpErrorMessage(e).slice(0, 500) } });
      throw new HttpError(400, mcpErrorMessage(e));
    }
  };

  // --- servers ---------------------------------------------------------------------------
  app.get('/api/workspaces/:id/mcp-servers', wrap((req) => {
    const ws = workspace(req, 'viewer');
    const role = roleOf(who(req), ws);
    return {
      servers: store.listMcpServers(ws).map((s) => publicServer(s, role)),
      catalog: role === 'owner' ? mcp.catalog.map((c) => ({ id: c.id, name: c.name, description: c.description ?? '', transport: c.transport, key: c.key ?? c.id, added: store.listMcpServers(ws).some((s) => s.catalogId === c.id) })) : [],
      policy: { workspaceServers: d.policy.workspaceServers, allowedHosts: role === 'owner' ? d.policy.allowedHosts : [], limits: { servers: MCP_LIMITS.serversPerWorkspace, maxTimeoutSec: MCP_LIMITS.maxTimeoutSec } },
      authKinds: MCP_AUTH_KINDS, role,
    };
  }));

  app.post('/api/workspaces/:id/mcp-servers', wrap((req) => asHttp(async () => {
    const p = who(req);
    const ws = workspace(req, 'owner');
    if (store.listMcpServers(ws).length >= MCP_LIMITS.serversPerWorkspace) throw new HttpError(400, `A workspace can connect at most ${MCP_LIMITS.serversPerWorkspace} MCP servers`);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const now = Date.now();
    const id = newId('mcp');
    let draft: McpServer;
    if (body.catalogId !== undefined) {
      const c = mcp.catalog.find((x) => x.id === body.catalogId);
      if (!c) throw new HttpError(400, 'No such server in the administrator\'s catalog');
      if (store.listMcpServers(ws).some((s) => s.catalogId === c.id)) throw new HttpError(400, `${c.name} is already connected`);
      draft = { id, workspaceId: ws, key: '', name: c.name, description: c.description, enabled: true, catalogId: c.id, transport: c.transport, url: c.url, auth: { kind: 'none' }, secretHints: {}, timeoutSec: MCP_LIMITS.defaultTimeoutSec, tools: [], policies: {}, createdAt: now, createdBy: p.user.id, updatedAt: now, updatedBy: p.user.id };
      draft = applyBody(draft, { key: body.key ?? c.key ?? c.id, ...(body.name ? { name: body.name } : {}) }, p.user.id);
    } else {
      if (!d.policy.workspaceServers) throw new HttpError(403, 'This server only allows MCP servers from the administrator\'s catalog (MCP_WORKSPACE_SERVERS=off)');
      if (body.url === undefined) throw new HttpError(400, 'URL is required');
      draft = { id, workspaceId: ws, key: '', name: '', enabled: true, transport: 'http', auth: { kind: 'none' }, secretHints: {}, timeoutSec: MCP_LIMITS.defaultTimeoutSec, tools: [], policies: {}, createdAt: now, createdBy: p.user.id, updatedAt: now, updatedBy: p.user.id };
      draft = applyBody(draft, { auth: { kind: 'none' }, ...body, key: body.key ?? '', name: body.name ?? '' }, p.user.id);
    }
    let saved = store.saveMcpServer(draft);
    access.log(p, { workspaceId: ws, action: 'mcp.server_added', targetType: 'workspace', targetId: ws, details: { server: saved.id, key: saved.key, host: hostOf(saved.url), catalog: saved.catalogId ?? '' } });
    // Try it right away: the owner sees the tools (or why it failed) without another click. The server is saved either way.
    let error: string | undefined;
    try { saved = await refresh(saved, p.user.id); } catch (e) { error = (e as Error).message; saved = store.getMcpServer(saved.id)!; }
    changed(ws);
    return { server: publicServer(saved, 'owner'), ...(error ? { error } : {}) };
  })));

  app.patch('/api/workspaces/:id/mcp-servers/:sid', wrap((req) => asHttp(() => {
    const p = who(req);
    const cur = server(req, 'owner');
    const saved = store.saveMcpServer(applyBody(cur, (req.body ?? {}) as Record<string, unknown>, p.user.id));
    mcp.forget(cur.id);
    access.log(p, { workspaceId: cur.workspaceId, action: 'mcp.server_updated', targetType: 'workspace', targetId: cur.workspaceId, details: { server: cur.id, key: saved.key, host: hostOf(saved.url), enabled: saved.enabled } });
    changed(cur.workspaceId);
    return publicServer(saved, 'owner');
  })));

  app.delete('/api/workspaces/:id/mcp-servers/:sid', wrap((req) => {
    const p = who(req);
    const cur = server(req, 'owner');
    store.deleteMcpServer(cur.id);
    mcp.forget(cur.id);
    access.log(p, { workspaceId: cur.workspaceId, action: 'mcp.server_removed', targetType: 'workspace', targetId: cur.workspaceId, details: { server: cur.id, key: cur.key, name: cur.name } });
    changed(cur.workspaceId);
    return { deleted: true };
  }));

  /** Connects and lists the tools again. New read-only tools are allowed in tests; changed ones are blocked until approved again. */
  app.post('/api/workspaces/:id/mcp-servers/:sid/refresh', wrap((req) => asHttp(async () => {
    const p = who(req);
    const cur = server(req, 'owner');
    mcp.forget(cur.id);
    const saved = await refresh(cur, p.user.id);
    access.log(p, { workspaceId: cur.workspaceId, action: 'mcp.tools_listed', targetType: 'workspace', targetId: cur.workspaceId, details: { server: cur.id, tools: saved.tools.length } });
    changed(cur.workspaceId);
    return publicServer(saved, 'owner');
  })));

  /** Approves a tool as it is now: tests and/or AI. The definition is pinned. */
  app.put('/api/workspaces/:id/mcp-servers/:sid/tools/:tool', wrap((req) => {
    const p = who(req);
    const cur = server(req, 'owner');
    const t = cur.tools.find((x) => x.name === req.params.tool);
    if (!t) throw notFound('tool (refresh the server\'s tools)');
    const b = (req.body ?? {}) as { tests?: unknown; ai?: unknown; readOnly?: unknown };
    const prev = cur.policies[t.name];
    const readOnly = b.readOnly === undefined ? prev?.readOnly : b.readOnly === true;
    const ai = b.ai === undefined ? !!prev?.ai : b.ai === true;
    const tests = b.tests === undefined ? !!prev?.tests : b.tests === true;
    if (ai && !isReadOnly(t, { readOnly })) throw new HttpError(400, `The AI only uses tools that only read data. "${t.name}" does not say it is read-only${t.annotations?.destructiveHint ? ' (the server marks it destructive)' : ''}; tick "only reads data" if you know it does.`);
    const policies = { ...cur.policies };
    if (!tests && !ai && !readOnly) delete policies[t.name];
    else policies[t.name] = { tests, ai, ...(readOnly ? { readOnly } : {}), pin: toolPin(t), approved: t, by: p.user.id, at: Date.now() };
    const saved = store.saveMcpServer({ ...cur, policies, updatedAt: Date.now(), updatedBy: p.user.id });
    access.log(p, { workspaceId: cur.workspaceId, action: 'mcp.tool_permissions', targetType: 'workspace', targetId: cur.workspaceId, details: { server: cur.id, tool: t.name, tests, ai, readOnly: !!readOnly, was: prev ? `${prev.tests ? 'tests' : ''}${prev.ai ? '+ai' : ''}` || 'none' : 'none', pin: toolPin(t) } });
    changed(cur.workspaceId);
    return publicServer(saved, 'owner');
  }));

  /** Calls a tool now: editors may call tools allowed in tests, owners any listed tool. Every call is in the activity log. */
  app.post('/api/workspaces/:id/mcp-servers/:sid/tools/:tool/call', wrap((req) => asHttp(async () => {
    const p = who(req);
    const cur = server(req, 'editor');
    const owner = access.can(p, cur.workspaceId, 'owner');
    const tool = String(req.params.tool);
    if (!owner) { const why = toolBlocked(cur, tool, 'tests'); if (why) throw new HttpError(403, why); }
    const b = (req.body ?? {}) as { arguments?: unknown };
    const args = buildArguments(typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {}), (s) => s);
    const r = await mcp.call(cur, tool, args, owner ? 'try' : 'tests');
    access.log(p, { workspaceId: cur.workspaceId, action: 'mcp.tool_called', targetType: 'workspace', targetId: cur.workspaceId, details: { server: cur.id, tool, ok: !r.isError, ms: r.durationMs } });
    return { ...r, text: r.text.slice(0, 20_000) };
  })));

  app.get('/api/workspaces/:id/mcp-servers/:sid/resources', wrap((req) => asHttp(async () => {
    const cur = server(req, 'editor');
    return { resources: await mcp.listResources(cur) };
  })));

  /** Tools steps may call (for the step editor) or the AI may use. */
  app.get('/api/workspaces/:id/mcp-tools', wrap((req) => {
    const ws = workspace(req, 'viewer');
    const use = req.query.use === 'ai' ? 'ai' : 'tests';
    return store.listMcpServers(ws).flatMap((s) => s.tools.filter((t) => !toolBlocked(s, t.name, use)).map((t) => ({
      server: s.key, serverName: s.name, tool: t.name, title: t.title ?? t.annotations?.title, description: t.description.slice(0, 1000), inputSchema: t.inputSchema,
      readOnly: isReadOnly(t, s.policies[t.name]), example: JSON.stringify(exampleArguments(t)),
    })));
  }));

  // --- planner: documents from MCP -----------------------------------------------------------
  const kindOf = (v: unknown): DocKind => (typeof v === 'string' && v in DOC_KINDS ? v as DocKind : 'requirements');
  const addDoc = (p: Principal, ws: string, title: string, kind: DocKind, text: string, sourceUrl?: string) => {
    if (store.listDocs(ws).length >= MAX_DOCS_PER_WORKSPACE) throw new HttpError(400, `A workspace holds up to ${MAX_DOCS_PER_WORKSPACE} documents; delete some first`);
    const clean = cleanText(text).slice(0, MAX_DOC_CHARS);
    if (!clean.trim()) throw new HttpError(400, 'The MCP server returned no text to keep');
    const now = Date.now();
    const saved = store.saveDoc({ id: newId('doc'), workspaceId: ws, title, kind, origin: 'mcp', ...(sourceUrl ? { sourceUrl } : {}), text: clean, chars: clean.length, createdAt: now, createdBy: p.user.id, updatedAt: now });
    access.log(p, { workspaceId: ws, action: 'planner.doc_added', targetType: 'workspace', targetId: ws, details: { title: saved.title, origin: 'mcp' } });
    d.broadcastTo(ws, { t: 'plannerChanged', workspaceId: ws });
    return docSummary(saved);
  };
  const byKey = (ws: string, key: unknown) => {
    if (typeof key !== 'string' || !key) throw new HttpError(400, 'server must be the key of one of this workspace\'s MCP servers');
    const s = store.listMcpServers(ws).find((x) => x.key === key);
    if (!s) throw new HttpError(400, `This workspace has no MCP server "${key.slice(0, 40)}"`);
    return s;
  };

  /** One tool result or resource as a planner document (e.g. a Jira epic through the company's Jira MCP server). */
  app.post('/api/workspaces/:id/planner/docs/mcp', wrap((req) => asHttp(async () => {
    const p = who(req);
    const ws = workspace(req, 'editor');
    d.needPlanner?.(ws);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const s = byKey(ws, b.server);
    const kind = kindOf(b.kind);
    if (b.resourceUri !== undefined) {
      const uri = str(b.resourceUri, 'resourceUri', 2000, true)!;
      const r = await mcp.readResource(s, uri);
      access.log(p, { workspaceId: ws, action: 'mcp.resource_read', targetType: 'workspace', targetId: ws, details: { server: s.id, uri: uri.slice(0, 200) } });
      return addDoc(p, ws, str(b.title, 'title', 200) ?? `${s.name}: ${uri}`.slice(0, 200), kind, r.text);
    }
    const tool = str(b.tool, 'tool', 128, true)!;
    const why = toolBlocked(s, tool, 'tests') && toolBlocked(s, tool, 'ai');
    if (why) throw new HttpError(403, toolBlocked(s, tool, 'tests')!);
    const args = buildArguments(typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {}), (x) => x);
    const r = await mcp.call(s, tool, args, toolBlocked(s, tool, 'tests') ? 'ai' : 'tests');
    access.log(p, { workspaceId: ws, action: 'mcp.tool_called', targetType: 'workspace', targetId: ws, details: { server: s.id, tool, ok: !r.isError, for: 'planner' } });
    if (r.isError) throw new HttpError(400, `${tool} answered with an error: ${r.text.slice(0, 300)}`);
    return addDoc(p, ws, str(b.title, 'title', 200) ?? `${s.name}: ${tool} ${JSON.stringify(args)}`.slice(0, 200), kind, resultText(r, MAX_DOC_CHARS));
  })));

  /** The AI picks read-only tools the owner allowed for it, calls them, and the results become one planner document. */
  app.post('/api/workspaces/:id/planner/mcp-gather', wrap((req) => asHttp(async () => {
    const p = who(req);
    const ws = workspace(req, 'editor');
    d.needPlanner?.(ws);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const goal = str(b.goal, 'goal', 2000, true)!;
    const model = d.aiFor(ws);
    if (!model) throw new AiUnavailableError('AI is off for this workspace: pick a model on the AI model page');
    if (!(model instanceof PromptedModel)) throw new AiUnavailableError(`${model.name} cannot gather context from MCP servers`);
    const servers = store.listMcpServers(ws).filter((s) => s.enabled);
    const tools: GatherTool[] = servers.flatMap((s) => s.tools.filter((t) => !toolBlocked(s, t.name, 'ai')).map((t) => ({ server: s.key, serverName: s.name, tool: t })));
    if (!tools.length) throw new HttpError(400, 'No MCP tool is allowed for the AI yet: on the MCP servers page, an owner ticks "AI" on the read-only tools it may use');
    const t0 = Date.now();
    const g = await gatherContext({
      goal, tools,
      ask: (a) => model.structured(a),
      call: (key, tool, args) => mcp.call(servers.find((s) => s.key === key)!, tool, args, 'ai'),
    });
    access.log(p, { workspaceId: ws, action: 'mcp.ai_gathered', targetType: 'workspace', targetId: ws, details: { model: model.name, calls: g.calls.map((c) => `${c.server}/${c.tool}${c.ok ? '' : ' (failed)'}`).join(', ').slice(0, 500), ms: Date.now() - t0 } });
    const ok = g.calls.filter((c) => c.ok);
    const doc = ok.length && b.save !== false ? addDoc(p, ws, str(b.title, 'title', 200) ?? `MCP context: ${goal}`.slice(0, 200), kindOf(b.kind), gatherDocument(goal, g)) : undefined;
    return { doc, note: g.note, rounds: g.rounds, model: model.name, calls: g.calls.map((c) => ({ ...c, text: c.text.slice(0, 2000) })) };
  })));
}
