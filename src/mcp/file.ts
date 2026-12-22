import { createHttpClient, type HttpClient } from '../integrations/http.js';
import { Connection, makeTransport, maskValues, McpConfigError, parseCatalog, fillEnv, type McpStepRunner } from './service.js';
import { toCallResult } from './tools.js';
import { MCP_LIMITS, McpError, type McpCatalogEntry, type McpToolInfo } from './types.js';

/**
 * healwright.mcp.json for the CLI and CI:
 *
 *   {
 *     "servers": [
 *       { "key": "orders", "url": "https://mcp.example.com/orders",
 *         "headers": { "Authorization": "Bearer ${ORDERS_MCP_TOKEN}" }, "tools": ["get_order", "create_test_order"] },
 *       { "key": "testdata", "transport": "stdio", "command": "npx", "args": ["-y", "@acme/testdata-mcp"],
 *         "env": { "TESTDATA_DB": "${TESTDATA_DB}" } }
 *     ]
 *   }
 *
 * "key" is the name test steps use, the same as on the studio's MCP servers
 * page, so a test runs unchanged in both. Secrets are ${ENV} references read
 * when the run starts, so the file can be committed. "tools" limits which
 * tools steps may call (default: any). The person running the CLI chose these
 * servers, so private hosts and local commands are allowed.
 */

const SECRETISH = /auth|token|key|secret|password|cookie|session/i;

export interface McpFile {
  runner: McpStepRunner & { close(): Promise<void>; keys: string[] };
}

export function loadMcpFile(raw: unknown, env: NodeJS.ProcessEnv, o: { http?: HttpClient } = {}): McpFile {
  const list = (raw as { servers?: unknown[] })?.servers;
  if (!Array.isArray(list) || list.length > 20) throw new McpConfigError('expected { "servers": [ ... ] } with at most 20 servers');
  // Same rules as the operator's catalog, with "key" as the id.
  const entries: Array<McpCatalogEntry & { tools?: string[]; timeoutSec?: number }> = parseCatalog({ servers: list.map((s) => ({ ...(s as object), id: (s as { key?: unknown; id?: unknown }).key ?? (s as { id?: unknown }).id })) }).map((e, i) => {
    const s = list[i] as { tools?: unknown; timeoutSec?: unknown };
    if (s.tools !== undefined && (!Array.isArray(s.tools) || s.tools.some((t) => typeof t !== 'string'))) throw new McpConfigError(`servers[${i}].tools must be a list of tool names`);
    const timeoutSec = s.timeoutSec === undefined ? undefined : Number(s.timeoutSec);
    if (timeoutSec !== undefined && !(timeoutSec > 0 && timeoutSec <= MCP_LIMITS.maxTimeoutSec)) throw new McpConfigError(`servers[${i}].timeoutSec must be 1..${MCP_LIMITS.maxTimeoutSec}`);
    for (const [h, v] of Object.entries(e.headers ?? {})) if (SECRETISH.test(h) && !/\$\{\w+\}/.test(v)) throw new McpConfigError(`servers[${i}].headers.${h} looks like a secret: write it as an environment variable reference like "Bearer \${ORDERS_MCP_TOKEN}", not the value itself`);
    for (const [k, v] of Object.entries(e.env ?? {})) if (SECRETISH.test(k) && !/\$\{\w+\}/.test(v)) throw new McpConfigError(`servers[${i}].env.${k} looks like a secret: write it as an environment variable reference like "\${${k}}"`);
    return { ...e, ...(s.tools ? { tools: s.tools as string[] } : {}), ...(timeoutSec ? { timeoutSec } : {}) };
  });
  const hosts = entries.flatMap((e) => { try { return e.url ? [new URL(e.url).host.toLowerCase(), new URL(e.url).hostname.toLowerCase()] : []; } catch { return []; } });
  const http = o.http ?? createHttpClient({ allowedHosts: hosts, timeoutMs: MCP_LIMITS.maxTimeoutSec * 1000 });

  // Resolve every ${ENV} now, so a missing variable fails before the first test.
  const resolved = entries.map((e) => {
    const fill = (rec: Record<string, string> | undefined, where: string) => Object.fromEntries(Object.entries(rec ?? {}).map(([k, v]) => [k, fillEnv(v, env, `${e.id}.${where}.${k}`)]));
    return { e, headers: fill(e.headers, 'headers'), env: fill(e.env, 'env') };
  });
  const conns = new Map<string, Connection>();
  const tools = new Map<string, McpToolInfo[]>();
  const conn = (key: string) => {
    const r = resolved.find((x) => x.e.id === key);
    if (!r) throw new McpError(`healwright.mcp.json has no server "${key}" (servers: ${resolved.map((x) => x.e.id).join(', ') || 'none'})`);
    let c = conns.get(key);
    if (!c) {
      c = new Connection(() => makeTransport({ transport: r.e.transport, url: r.e.url, command: r.e.command, args: r.e.args, env: r.env, cwd: r.e.cwd, headers: r.headers }, http, async () => ({})), (r.e.timeoutSec ?? MCP_LIMITS.defaultTimeoutSec) * 1000);
      conns.set(key, c);
    }
    return { r, c };
  };
  const mask = resolved.flatMap((r) => [...Object.values(r.headers), ...Object.values(r.env)]).flatMap((v) => [v, v.replace(/^Bearer\s+/i, '')]).filter((v) => v.length >= 6);

  return {
    runner: {
      keys: resolved.map((r) => r.e.id),
      async call(key, tool, args, o2) {
        const { r, c } = conn(key);
        if (r.e.tools && !r.e.tools.includes(tool)) throw new McpError(`healwright.mcp.json allows only ${r.e.tools.join(', ')} on "${key}", not "${tool}"`);
        const t0 = Date.now();
        try {
          const raw = await c.use((cl) => cl.callTool(tool, args, o2?.timeoutMs ?? (r.e.timeoutSec ?? MCP_LIMITS.defaultTimeoutSec) * 1000));
          const res = toCallResult(raw, Date.now() - t0);
          let json = res.json;
          if (json !== undefined) { try { json = JSON.parse(maskValues(JSON.stringify(json), mask)); } catch { json = undefined; } }
          const { json: _raw, ...rest } = res;
          return { ...rest, text: maskValues(res.text, mask), ...(json !== undefined ? { json } : {}), server: r.e.name };
        } catch (e) { throw new McpError(maskValues((e as Error).message, mask)); }
      },
      tool: (key, name) => tools.get(key)?.find((t) => t.name === name),
      async close() { await Promise.all([...conns.values()].map((c) => c.close())); },
    },
  };
}
