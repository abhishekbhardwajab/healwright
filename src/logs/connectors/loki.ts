import { LogSourceError, levelRank, type LogConnector, type LogEntry } from '../types.js';
import { baseUrl, basic, call, entry, firstOf, json, keep } from './common.js';

/**
 * Grafana Loki, directly or through a Grafana data source (so a Grafana
 * service account token is enough; no separate Loki credentials).
 */
export const lokiConnector: LogConnector = {
  kind: 'loki',
  label: 'Grafana Loki',
  description: 'Read errors from Loki, directly or through your Grafana (data source proxy), for the time of each run.',
  fields: [
    { key: 'baseUrl', label: 'Loki or Grafana URL', required: true, type: 'url', placeholder: 'https://grafana.your-company.com' },
    { key: 'via', label: 'Connect through', type: 'select', options: ['grafana', 'loki'], default: 'grafana', help: 'grafana: the URL is Grafana and the data source UID below picks Loki. loki: the URL is Loki itself.' },
    { key: 'datasourceUid', label: 'Loki data source UID (Grafana)', placeholder: 'P8E80F9AEF21F6940', help: 'Connections → Data sources → Loki: the UID is in the page address.' },
    { key: 'username', label: 'User (Loki basic auth, e.g. Grafana Cloud user id)', placeholder: '123456' },
    { key: 'token', label: 'Token', secret: true, help: 'Grafana: a service account token with Viewer. Loki: the password or token for the user above, or a bearer token.' },
    { key: 'tenant', label: 'Tenant (X-Scope-OrgID)', placeholder: 'optional' },
  ],
  queryHelp: 'A LogQL stream selector, optionally with filters. healwright adds an error filter and the run\'s time window.',
  queryPlaceholder: '{app="shop", env="staging"}',

  validate(config, _secrets, http) {
    baseUrl(config, http, 'baseUrl', 'Loki URL');
    const via = String(config.via ?? 'grafana');
    if (via !== 'grafana' && via !== 'loki') throw new LogSourceError('Connect through must be grafana or loki');
    if (via === 'grafana' && !/^[\w-]{1,64}$/.test(String(config.datasourceUid ?? ''))) throw new LogSourceError('Through Grafana, the Loki data source UID is required');
    if (config.tenant !== undefined && config.tenant !== '' && !/^[\w.|-]{1,128}$/.test(String(config.tenant))) throw new LogSourceError('Tenant must be letters, digits, _ . - or |');
  },

  async search(q, t, http) {
    const base = baseUrl(t.config, http, 'baseUrl', 'Loki URL');
    if (!/^\s*\{/.test(q.query)) throw new LogSourceError('The query must start with a stream selector, e.g. {app="shop"}');
    let logql = q.query.trim();
    if (levelRank(q.minLevel) >= levelRank('warn')) {
      logql += levelRank(q.minLevel) >= levelRank('error')
        ? ' |~ "(?i)(error|fatal|critical|exception|panic|severe|traceback)"'
        : ' |~ "(?i)(warn|error|fatal|critical|exception|panic|severe|traceback)"';
    }
    const via = String(t.config.via ?? 'grafana');
    const path = via === 'grafana' ? `/api/datasources/proxy/uid/${encodeURIComponent(String(t.config.datasourceUid))}/loki/api/v1/query_range` : '/loki/api/v1/query_range';
    const params = new URLSearchParams({ query: logql, start: `${q.from}000000`, end: `${q.to}000000`, limit: String(q.limit), direction: 'forward' });
    const headers: Record<string, string> = { accept: 'application/json' };
    if (t.secrets.token) headers.authorization = t.config.username ? basic(String(t.config.username), t.secrets.token) : `Bearer ${t.secrets.token}`;
    if (t.config.tenant) headers['x-scope-orgid'] = String(t.config.tenant);
    const res = await call(http, `${base}${path}?${params}`, { method: 'GET', headers }, t.secrets, 'Loki');
    const body = json(res, 'Loki') as { data?: { result?: Array<{ stream?: Record<string, string>; values?: Array<[string, string]> }> } };
    const out: Array<LogEntry | undefined> = [];
    for (const s of body.data?.result ?? []) {
      const labels = s.stream ?? {};
      for (const [ns, line] of s.values ?? []) {
        let parsed: Record<string, unknown> | undefined;
        if (line.trimStart().startsWith('{')) { try { parsed = JSON.parse(line); } catch { /* plain text */ } }
        out.push(entry({
          ts: ns,
          message: parsed ? firstOf(parsed, ['message', 'msg', 'error', 'err']) ?? line : line,
          level: firstOf(labels, ['level', 'detected_level', 'severity', 'lvl']) ?? (parsed && firstOf(parsed, ['level', 'severity', 'lvl', 'log.level'])),
          service: firstOf(labels, ['service_name', 'service', 'app', 'job', 'container']) ?? (parsed && firstOf(parsed, ['service', 'service.name', 'app'])),
          host: firstOf(labels, ['host', 'hostname', 'pod', 'instance']),
          traceId: firstOf(labels, ['trace_id', 'traceId']) ?? (parsed && firstOf(parsed, ['trace_id', 'traceId', 'trace.id'])),
        }));
      }
    }
    return keep(out, q);
  },
};
