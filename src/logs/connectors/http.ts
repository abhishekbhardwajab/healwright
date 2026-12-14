import { LogSourceError, type LogConnector, type LogEntry, type LogQuery } from '../types.js';
import { at, baseUrl, call, entry, json, keep } from './common.js';

const PLACEHOLDERS = ['from', 'to', 'fromSec', 'toSec', 'fromIso', 'toIso', 'query', 'limit', 'minLevel'] as const;

function values(q: LogQuery): Record<(typeof PLACEHOLDERS)[number], string> {
  return {
    from: String(q.from), to: String(q.to), fromSec: String(Math.floor(q.from / 1000)), toSec: String(Math.ceil(q.to / 1000)),
    fromIso: new Date(q.from).toISOString(), toIso: new Date(q.to).toISOString(), query: q.query, limit: String(q.limit), minLevel: q.minLevel,
  };
}

/** Fills {from}, {toIso}, {query}… with each value passed through `esc`. */
export function fill(template: string, q: LogQuery, esc: (s: string) => string) {
  const v = values(q);
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in v ? esc(v[k as keyof typeof v]) : m));
}

/**
 * Any HTTP endpoint that answers with JSON: an in-house log API, Graylog,
 * New Relic, Sumo Logic, a Grafana data source proxy, or a small script that
 * reads files. The URL (and body) take placeholders for the run's time window.
 */
export const httpConnector: LogConnector = {
  kind: 'http',
  label: 'Any JSON HTTP API',
  description: 'Call any HTTP endpoint that returns log entries as JSON (in-house log APIs, Graylog, New Relic, Sumo Logic…).',
  fields: [
    { key: 'url', label: 'URL', required: true, type: 'url', placeholder: 'https://logs.your-company.com/api/search?from={fromIso}&to={toIso}&q={query}', help: `Placeholders: ${PLACEHOLDERS.map((p) => `{${p}}`).join(' ')}` },
    { key: 'method', label: 'Method', type: 'select', options: ['GET', 'POST'], default: 'GET' },
    { key: 'body', label: 'Body (POST, JSON)', placeholder: '{"query": "{query}", "from": {from}, "to": {to}}' },
    { key: 'headerName', label: 'Auth header', default: 'Authorization' },
    { key: 'token', label: 'Auth header value', secret: true, help: 'Sent as is; a value without a space is sent as "Bearer <value>" in the Authorization header.' },
    { key: 'entriesPath', label: 'Where the entries are', placeholder: 'data.items', help: 'Dot path to the list in the reply. Empty = the reply is the list.' },
    { key: 'timeField', label: 'Time field', default: 'timestamp' },
    { key: 'messageField', label: 'Message field', default: 'message' },
    { key: 'levelField', label: 'Level field', default: 'level' },
    { key: 'serviceField', label: 'Service field', default: 'service' },
  ],
  queryHelp: 'Whatever your endpoint expects; it is put where {query} appears.',
  queryPlaceholder: 'service=checkout',

  validate(config, _secrets, http) {
    const raw = String(config.url ?? '');
    const probe = fill(raw, { from: 0, to: 0, query: 'x', minLevel: 'error', limit: 1 }, encodeURIComponent);
    baseUrl({ url: probe }, http, 'url', 'URL');
    const method = String(config.method ?? 'GET');
    if (method !== 'GET' && method !== 'POST') throw new LogSourceError('Method must be GET or POST');
    if (!/^[A-Za-z0-9-]{1,60}$/.test(String(config.headerName || 'Authorization'))) throw new LogSourceError('Auth header must be a header name');
    if (/^(host|content-length|transfer-encoding|connection)$/i.test(String(config.headerName || ''))) throw new LogSourceError('That header cannot be used for authentication');
    for (const k of ['entriesPath', 'timeField', 'messageField', 'levelField', 'serviceField']) {
      if (config[k] !== undefined && !/^[\w@.\-]{0,120}$/.test(String(config[k]))) throw new LogSourceError(`${k} must be a dot path like data.items`);
    }
  },

  async search(q, t, http) {
    const url = fill(String(t.config.url), q, encodeURIComponent);
    baseUrl({ url }, http, 'url', 'URL');
    const method = String(t.config.method || 'GET') === 'POST' ? 'POST' : 'GET';
    const header = String(t.config.headerName || 'Authorization').toLowerCase();
    const headers: Record<string, string> = { accept: 'application/json' };
    if (t.secrets.token) headers[header] = header === 'authorization' && !/\s/.test(t.secrets.token) ? `Bearer ${t.secrets.token}` : t.secrets.token;
    let body: string | undefined;
    if (method === 'POST') {
      headers['content-type'] = 'application/json';
      body = fill(String(t.config.body || '{}'), q, (s) => JSON.stringify(s).slice(1, -1));
    }
    const res = await call(http, url, { method, headers, body }, t.secrets, 'The log API');
    const reply = json(res, 'The log API');
    const list = at(reply, String(t.config.entriesPath ?? ''));
    if (!Array.isArray(list)) throw new LogSourceError(`The reply has no list at "${t.config.entriesPath || '(top level)'}"`);
    const f = (k: string, d: string) => String(t.config[k] || d);
    const out: Array<LogEntry | undefined> = list.map((o) => entry({
      ts: at(o, f('timeField', 'timestamp')),
      message: at(o, f('messageField', 'message')),
      level: at(o, f('levelField', 'level')),
      service: at(o, f('serviceField', 'service')),
      host: at(o, 'host'),
      traceId: at(o, 'traceId') ?? at(o, 'trace_id'),
    }));
    return keep(out, q);
  },
};
