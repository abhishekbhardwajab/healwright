import { LogSourceError, levelRank, type LogConnector, type LogEntry } from '../types.js';
import { baseUrl, call, entry, firstOf, json, keep } from './common.js';

/** Datadog Log Management, through the v2 logs search API. */
export const datadogConnector: LogConnector = {
  kind: 'datadog',
  label: 'Datadog',
  description: 'Search Datadog logs for errors during each run.',
  fields: [
    { key: 'baseUrl', label: 'Datadog API URL', required: true, type: 'url', default: 'https://api.datadoghq.com', help: 'Matches your site: api.datadoghq.com, api.datadoghq.eu, api.us3.datadoghq.com, api.us5.datadoghq.com, api.ap1.datadoghq.com' },
    { key: 'apiKey', label: 'API key', secret: true, required: true },
    { key: 'appKey', label: 'Application key', secret: true, required: true, help: 'Needs the logs_read_data scope.' },
  ],
  queryHelp: 'Datadog log search syntax. healwright adds a status filter and the run\'s time window.',
  queryPlaceholder: 'service:checkout env:staging',

  validate(config, secrets, http) {
    baseUrl(config, http, 'baseUrl', 'Datadog API URL');
    if (!secrets.apiKey || !secrets.appKey) throw new LogSourceError('Datadog needs an API key and an application key');
  },

  async search(q, t, http) {
    const base = baseUrl(t.config, http, 'baseUrl', 'Datadog API URL');
    const min = levelRank(q.minLevel);
    const status = min >= levelRank('fatal') ? 'status:(critical OR emergency OR alert)'
      : min >= levelRank('error') ? 'status:(error OR critical OR emergency OR alert)'
      : min >= levelRank('warn') ? 'status:(warn OR error OR critical OR emergency OR alert)' : '';
    const query = [q.query.trim(), status].filter(Boolean).join(' ') || '*';
    const res = await call(http, `${base}/api/v2/logs/events/search`, {
      method: 'POST',
      headers: { 'dd-api-key': t.secrets.apiKey, 'dd-application-key': t.secrets.appKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ filter: { query, from: new Date(q.from).toISOString(), to: new Date(q.to).toISOString() }, sort: 'timestamp', page: { limit: Math.min(q.limit, 1000) } }),
    }, t.secrets, 'Datadog');
    const body = json(res, 'Datadog') as { data?: Array<{ attributes?: Record<string, unknown> }> };
    const out: Array<LogEntry | undefined> = (body.data ?? []).map((d) => {
      const a = d.attributes ?? {};
      return entry({
        ts: a.timestamp,
        message: firstOf(a, ['message', 'attributes.message', 'attributes.error.message']),
        level: a.status,
        service: a.service,
        host: a.host,
        traceId: firstOf(a, ['attributes.trace_id', 'attributes.dd.trace_id', 'attributes.traceId']),
      });
    });
    return keep(out, q);
  },
};
