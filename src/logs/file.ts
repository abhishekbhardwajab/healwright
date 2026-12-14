import { connectorRegistry } from './connectors/index.js';
import { decide, ISSUE_KEY, type DecisionBook } from './book.js';
import type { ReadySource } from './collect.js';
import { normalizeMessage } from './fingerprint.js';
import { LOG_DECISIONS, LOG_LEVELS, LogSourceError, type KnownLogError, type LogConnector, type LogDecisionAction, type LogLevel } from './types.js';
import type { HttpClient } from '../integrations/http.js';

/**
 * healwright.logs.json for the CLI:
 *
 *   {
 *     "sources": [{ "kind": "loki", "name": "Loki", "config": { "baseUrl": "https://loki.example.com", "via": "loki" },
 *                   "secrets": { "token": "${LOKI_TOKEN}" }, "query": "{app=\"shop\"}", "minLevel": "error" }],
 *     "known":   [{ "fingerprint": "lf_…", "action": "link", "issueKey": "SHOP-12" },
 *                 { "match": "connection pool exhausted", "action": "ignore" }]
 *   }
 *
 * Secrets are written as ${ENV_VAR} and read from the environment, so the file
 * can be committed. "known" is what the studio's Server logs page exports.
 */
export interface LogsFile {
  sources: ReadySource[];
  book: DecisionBook;
  /** Hosts the file names: the CLI may reach them even on a private network (the person running it chose them). */
  hosts: string[];
}

export class LogsFileError extends Error {}

const ENV_REF = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

export function loadLogsFile(raw: unknown, env: NodeJS.ProcessEnv, extra: LogConnector[] = []): LogsFile {
  const connectors = connectorRegistry(extra);
  const o = raw as { sources?: unknown; known?: unknown } | null;
  if (!o || typeof o !== 'object') throw new LogsFileError('expected an object with "sources" (and optionally "known")');
  const list = o.sources === undefined ? [] : o.sources;
  if (!Array.isArray(list) || list.length > 10) throw new LogsFileError('"sources" must be a list of at most 10 log sources');
  const hosts = new Set<string>();
  const sources: ReadySource[] = list.map((s: Record<string, unknown>, i: number) => {
    const where = `sources[${i}]`;
    if (!s || typeof s !== 'object') throw new LogsFileError(`${where} must be an object`);
    const c = connectors.get(String(s.kind));
    if (!c) throw new LogsFileError(`${where}: unknown kind "${String(s.kind)}" (${[...connectors.keys()].join(', ')})`);
    const config = (s.config ?? {}) as Record<string, string | number | boolean>;
    if (typeof config !== 'object' || Array.isArray(config)) throw new LogsFileError(`${where}.config must be an object`);
    for (const f of c.fields) if (!f.secret && config[f.key] === undefined && f.default !== undefined) config[f.key] = f.default;
    const secrets: Record<string, string> = {};
    for (const [k, v] of Object.entries((s.secrets ?? {}) as Record<string, unknown>)) {
      if (!c.fields.some((f) => f.secret && f.key === k)) throw new LogsFileError(`${where}: unknown secret "${k}" for ${c.label}`);
      const m = typeof v === 'string' ? v.match(ENV_REF) : null;
      if (!m) throw new LogsFileError(`${where}.secrets.${k} must be an environment variable reference like "\${SPLUNK_TOKEN}", not the secret itself`);
      const val = env[m[1]];
      if (!val) throw new LogsFileError(`${where}.secrets.${k}: environment variable ${m[1]} is not set`);
      secrets[k] = val;
    }
    for (const f of c.fields) if (f.type === 'url' && config[f.key]) { try { hosts.add(new URL(String(config[f.key]).replace(/\{\w+\}/g, 'x')).host.toLowerCase()); } catch { /* validate says why */ } }
    const minLevel = (s.minLevel ?? 'error') as LogLevel;
    if (!LOG_LEVELS.includes(minLevel)) throw new LogsFileError(`${where}.minLevel must be one of ${LOG_LEVELS.join(', ')}`);
    const pad = (k: string, d: number) => { const n = s[k] === undefined ? d : Number(s[k]); if (!Number.isFinite(n) || n < 0 || n > 600) throw new LogsFileError(`${where}.${k} must be 0..600`); return n * 1000; };
    {
      // The CLI's user chose these hosts; only the shape is checked here.
      const allowAll: Pick<HttpClient, 'checkUrl'> = { checkUrl: (u: string) => { const x = new URL(u); if (x.protocol !== 'https:' && x.protocol !== 'http:') throw new Error('must be http(s)'); return x; } };
      try { c.validate(config, secrets, allowAll as HttpClient); } catch (e) { throw new LogsFileError(`${where}: ${e instanceof LogSourceError ? e.message : (e as Error).message}`); }
    }
    return { id: `file-${i + 1}`, name: String(s.name ?? c.label).slice(0, 80), kind: c.kind, connector: c, target: { config, secrets }, query: String(s.query ?? ''), minLevel, padBeforeMs: pad('padBeforeSec', 5), padAfterMs: pad('padAfterSec', 5) };
  });

  const known = o.known === undefined ? [] : o.known;
  if (!Array.isArray(known) || known.length > 5000) throw new LogsFileError('"known" must be a list');
  const byFp = new Map<string, KnownLogError>();
  const byText: Array<{ match: string; k: KnownLogError }> = [];
  known.forEach((k: Record<string, unknown>, i: number) => {
    const where = `known[${i}]`;
    const action = k?.action as LogDecisionAction;
    if (!LOG_DECISIONS.includes(action)) throw new LogsFileError(`${where}.action must be one of ${LOG_DECISIONS.join(', ')}`);
    const issueKey = typeof k.issueKey === 'string' ? k.issueKey.toUpperCase() : undefined;
    if (action === 'link' && (!issueKey || !ISSUE_KEY.test(issueKey))) throw new LogsFileError(`${where}: "link" needs an issueKey like SHOP-12`);
    const base: KnownLogError = { workspaceId: 'file', fingerprint: String(k.fingerprint ?? `match:${i}`), pattern: String(k.pattern ?? (typeof k.match === 'string' ? normalizeMessage(k.match) : '')), sample: String(k.sample ?? k.match ?? ''),
      ...(typeof k.service === 'string' ? { service: k.service } : {}), level: 'error', firstSeen: 0, lastSeen: 0, failedRuns: 0, passedRuns: 0, tests: [], history: [] };
    const entry = decide(base, { action, ...(issueKey ? { issueKey } : {}), ...(typeof k.issueUrl === 'string' ? { issueUrl: k.issueUrl } : {}), by: 'file', origin: 'file', reviewed: true, at: 0 });
    if (typeof k.fingerprint === 'string') byFp.set(k.fingerprint, entry);
    else if (typeof k.match === 'string' && k.match.trim()) byText.push({ match: k.match.toLowerCase(), k: entry });
    else throw new LogsFileError(`${where} needs "fingerprint" (from the studio's export) or "match" (text the message contains)`);
  });
  const book: DecisionBook = {
    get: (fp) => byFp.get(fp),
    decided: () => [...byFp.values()].filter((k) => k.pattern),
    byText: (message, service) => byText.find((t) => message.toLowerCase().includes(t.match) && (!t.k.service || t.k.service === service))?.k,
  };
  return { sources, book, hosts: [...hosts] };
}
